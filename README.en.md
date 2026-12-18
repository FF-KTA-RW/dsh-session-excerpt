# dsh-session-excerpt

[简体中文](./README.md) | **English**

**[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin: move older conversation out of the model's visible context to save tokens, while the session history stays intact and the removed content can be read back on demand.**

Context grows with the conversation, so every turn resends the history before it. DSH's built-in `/compact` replaces old content with a summary, which is lossy. This plugin takes a different route: **it only removes content from the model-visible surface — not a single byte is deleted from the log.** Sessions can still be forked, resumed, replayed and exported, and the model can read the original text back through a tool when it actually needs it.

## Features

- **Nothing is deleted**: truncation only changes what the model sees. The log stays append-only and fully replayable.
- **Two entry points**: the `/excerpt` command, or the "✂ Truncate" button under any finished answer. Both run the same host implementation.
- **Precise marker**: the host renders a separator row at the cut; each truncation also raises a toast stating how many items and roughly how many tokens were cut.
- **Recall on demand**: the `session_excerpt_recall` tool offers a status listing, keyword search, time ranges and neighbour expansion. Nothing is read unless asked, so it costs tokens only when used.
- **Stays off the boundaries**: endpoints automatically skip the system prompt and fall back to cuts that never split a tool call.
- **Carry**: `/carry` or the "Carry" button under each finished answer copies the currently retained context into a new session and opens it — the reverse of a branch (it keeps the lower half), leaving the original session untouched. Each answer's button uses that answer as its cutoff, copying only up to and including it; `/carry` with no arguments copies the whole currently retained context, and `/carry --to <seq>` names a cutoff node explicitly.

## Usage

### Slash command

```text
/excerpt                          truncate using the saved floor
/excerpt --upto <seq>             truncate up to a specific surface node, inclusive
/excerpt --anchor <seq>           set an anchor: keep up to this message
/excerpt --anchor none            clear the anchor
/excerpt --keep-prompt on|off     whether to merge and keep the workspace instructions (default on)
/carry                           carry: copy the currently retained context into a new session
/carry --to <seq>                carry: keep only up to the given surface node (inclusive)
```

### Truncation floor

The floor is made of two independent settings: a **keep user instructions** switch and an optional **anchor**. The system prompt is always kept and has no switch.

| Setting | What truncation does |
|---|---|
| switch on, no anchor | truncate after the system prompt — keep the system prompt and the merged user instructions, clear the rest of the conversation |
| switch on, with an anchor | leave the head untouched and truncate after the anchor |
| switch off | no merge, no instructions kept; whatever is cut gets re-injected by the host next turn |

**The switch: keep user instructions** (on by default). When an instruction file changes, `dsh-agent-instructions` appends the **complete new content** and the old copy stays in context. With the switch on, the plugin merges the injections of each file into one up-to-date copy: with no anchor it writes the merged copy back to the baseline (the kept prefix is only the system prompt plus instructions, so the cache cost is negligible); with an anchor the head is untouched and the difference from the baseline is appended after the checkpoint. If merging is not possible it says so in the result.

**The anchor: keep up to a message.** Click "⌅ Set floor" under any finished answer to pin the boundary there; click again to clear it. Setting an anchor validates on the spot — pointing at a message that is no longer in context fails immediately instead of at truncation time.

Setting a floor does **not** truncate; it only writes a `plugin:session-excerpt/floor` log record that survives restart, fork and resume and takes no model context.

**In-history routes are refused.** Some model routes append a changed system prompt in the middle of the history instead of replacing it in place. Any prefix truncation there would leave a stale prompt behind, so the plugin refuses with an explanation and asks you to `/compact` first.

### Button and header controls

- Under every finished answer: "⌅ Set floor" (shown as "⌅ Floor set" once chosen), "✂ Truncate" and "Carry" (延续重组).
- At the top of the session page: the "Keep user instructions" switch and "⇥ Jump to floor" (hover shows the turn, click scrolls there).
- Truncating, setting a floor and clearing it each show a toast at the top for about 8 seconds.
- Buttons dim and sink while pressed and go semi-transparent while a command runs.

### Carry

Copies the part that is **still retained in the model-visible context** into a new session as its opening, then opens the new session (the reverse of a branch, which keeps the upper half). The original session is never modified.

- **Cutoff position**: the "延续重组" button under an answer uses that answer as its cutoff — only the retained dialogue up to and including that answer is copied; anything after it is left behind. `/carry` with no arguments still copies the whole currently retained context; `/carry --to <seq>` explicitly names the cutoff surface node (seq is the visible-context node number, not a round number; `/excerpt --upto` cuts through a node, while `--to` keeps through it). Choosing a cutoff only affects this copy: the original session is not truncated, and no floor or checkpoint is written. If the cutoff splits a tool call, everything that can be kept is kept; invalid call blocks / orphan results across the cutoff are dropped and counted in the success text.
- **What is copied**: real user prompts, assistant replies (thinking, text and tool-call blocks) and tool results. Tool calls are re-paired by `callId`; fragments without a complete pair are dropped and counted in the result (e.g. "丢弃 2 条不完整片段").
- **What is not copied**: system prompts, user instructions (AGENTS.md and friends), injected reminders such as time, skill catalogs or runtime context, and truncation checkpoints. The new session injects its own, so it continues cleanly from the retained part instead of carrying stale reminders.
- **Title and origin**: the new title is "original title（延续重组）"; a `plugin:session-excerpt/carry` record at the end of the new log keeps the source session id (never enters the model context). Message ids and tool-call ids are freshly generated; attachment references reuse the global attachment store, so images and files still resolve.
- **Entry and confirmation**: the "延续重组" button under each finished answer opens a confirmation dialog that states the cutoff ("up to this answer"), then creates the session and switches to it automatically. The `/carry` slash command (with no `--to`, it copies the whole retained context) runs directly without a dialog; typed by hand it cannot switch the client layout, so the new session appears in the sidebar instead.
- **Preconditions**: only when the current turn is idle and no compaction lock is held. If there is no dialogue to carry (only system prompt, injections or checkpoints) or every fragment is incomplete, the command fails with a clear error and creates nothing.
- **Version**: creation uses the host's 0.3.0-rc.4 `sessionData` / `agents` / `workspaceRegistry` services. On older hosts lacking them, `/carry` reports that it is unsupported instead of failing silently; other features are unaffected.

### Reading back what was cut

The agent can call `session_excerpt_recall`. Four shapes, chosen by the arguments:

| Goal | Arguments |
|---|---|
| How many truncations, and when | **none** |
| Keyword search | `query` |
| Time range | `from` / `to` |
| Conversation around one message | `cursor` + `before` / `after` |

**Keyword syntax**:

| Form | Meaning | SQL analogue |
|---|---|---|
| `blue` | contains | `like '%blue%'` |
| `blue green` | contains both | `like '%blue%' and like '%green%'` |
| `blue\|green` | contains either | `like '%blue%' or like '%green%'` |
| `blue green\|red` | (blue and green) or red | composition |
| `conf*` | `*` matches any run of characters | `like 'conf%'` |

**Time syntax**: an absolute time (`2026-11-30 20:00`) or a relative span (`30m`, `2h`, `3d`, meaning "that long before now").

A bare date period is always interpreted in **local time**, and `to` takes the **end** of that period, so passing the same period to both `from` and `to` covers the whole period:

| Form | `from` | `to` |
|---|---|---|
| `2026-11-30` | that day 00:00 | that day 23:59:59.999 |
| `2026-11` | 1st 00:00 | last day 23:59:59.999 |
| `2026` | Jan 1 00:00 | Dec 31 23:59:59.999 |

Malformed values (`2026-13`, `2026-02-31`) are rejected rather than silently rolled over by `Date`.

**Scope**: defaults to `scope: "truncated"`, only content already removed from the context. `scope: "all"` also searches messages still in the context.

**Locating results**: every hit carries a `#seq`. Pass it back as `cursor` to read the `before` / `after` neighbours.

**Other arguments**: `offset` for paging, `limit` for the page size (defaults to the plugin config, must be greater than 0). `before` and `after` are capped at 100.

Nothing is read unless asked; you pay only for the window you request. The tool is concurrency-safe, so the model may call it several times in one turn.

**The two modes cannot be mixed**: `cursor` (expansion) and `query` / `from` / `to` (search) must be separate calls; passing both is an error. In `cursor` mode the range is decided by `before` / `after`, so `limit` / `offset` do not apply and are rejected if passed.

**Performance**: the search is one linear scan over the session log, with no index — a millisecond-to-low-tens-of-milliseconds range (roughly 10 ms for a 20,000-message session, varying with the machine and data shape). Each message body is capped by `recallMaxChars`, so hitting a huge system prompt cannot blow up the output.

**Bad arguments never fall back silently**: invalid `scope`, `limit ≤ 0`, negative `before` / `after`, unknown arguments, an empty `query` (`""` or just `|`), and the mode conflict above are all rejected with an explanation. When `before` / `after` / `limit` exceed their cap, they are clamped and the result says so.

**Result line format**: top-level result lines start at column 0 with `[#seq]`; newlines inside a message body are indented by four spaces. Recalled history that itself contains `[#N]` therefore cannot be confused with a result line, and the output is safe to parse line by line.

**No silent fallback when nothing matches**: the tool says "nothing matched" and suggests loosening the keyword, dropping the time bounds, or switching `scope`. A bad `cursor` or an unparsable time also produces an error, and the hint branches on the current `scope` (it will not tell you to try `all` when you are already there).

## The two markers on screen

1. **Separator row**: rendered by the host from the compaction events, landing on the cut. Its **title wording is the host's own "compacted" phrasing and cannot be changed by this plugin**.
2. **Truncation notice**: after each truncation a toast at the top reports how many items were cut and the approximate token count; when the cut falls inside a turn, that turn's tail also shows the badge.

Together they answer both "where" and "how much".

## Behaviour notes

- Truncation changes only what the model sees; the session log is untouched, so fork, resume, replay and export keep working.
- Endpoints automatically skip the system prompt and fall back to cuts that never split a tool call.
- Truncation requires an idle turn, and is refused while a compaction is already running.
- Running it again when only the previous checkpoint remains is refused, instead of overwriting the old marker.

## Install

Published on npm, so install it directly:

```sh
dsh plugin --profile <profile> add dsh-session-excerpt
```

> For the first 24 hours after a release, pnpm skips a version that is too new and resolves nothing. Name the version instead: `dsh plugin --profile <profile> add dsh-session-excerpt@0.2.0`.

Then enable the row on the Plugins page and restart DeepSeek Harness — the client half is a browser module, so refresh the page once too.

**Installing from source**: clone the repository, then use the Plugins page → **Add plugin** → choose that directory. That registers both the dependency and the bundle in one step.

The CLI works too, but it only does half the job:

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-session-excerpt
```

That command just forwards the dependency to pnpm. **Sitting in `node_modules` does not make DSH load it** — what actually decides is `dsh.profile.bundles` in the profile's `package.json`; without that entry the plugin silently never loads and nothing is reported. So afterwards, enable the `dsh-session-excerpt` row on the Plugins page.

Requires DSH **0.2.2-rc.5 or newer, below 0.4.0** (0.3.0-rc.2 is supported and tested). Outside that range DSH skips the plugin with a diagnostic instead of running it incompatibly.

Once configured, **restart DeepSeek Harness**. The client half is a browser module, so refresh the page once as well.

### Developing from source

```sh
cd dsh-session-excerpt
npm test    # all assertions, no dependencies to install
```

There is no build step: `index.js` is the host half and `client.js` is loaded directly by `window.__ModuleLoader__`.

`npm test` does not cover real session writes. A separate end-to-end check drives a real `Session` through the production validation path. It needs the Electron runtime with `ELECTRON_RUN_AS_NODE=1`, so it is not part of CI:

```sh
node test/real-session.check.mjs
```

## Configuration

Three fields, written under `- id: session-excerpt` in the profile's `cordis.patch.yml`.

| Key | Default | Meaning |
|---|---|---|
| `recallLimit` | 20 | Default number of messages per recall, max 100 |
| `recallMaxChars` | 1200 | Per-message character cap (200–20000) |
| `descriptionLanguage` | `auto` | Language of the `/excerpt` description: `auto` / `zh` / `en` |

```yaml
- id: session-excerpt
  name: dsh-session-excerpt
  config:
    recallLimit: 20
    recallMaxChars: 1200
    descriptionLanguage: auto
```

### About `descriptionLanguage`

Built-in commands such as `/compact` do change with the interface language, but through **client-side localisation**: `dsh-client-ui-commands` registers `label.compact` / `description.compact` / `token.compact` in its own `command` namespace, and the menu looks them up by the active language.

A third-party command cannot take that route:

- those entries belong to a `command` namespace that package already registered, and `ctx.locale.register(ns, locale, dict)` throws when a `(namespace, locale)` pair already exists — a plugin cannot append entries;
- the description is registered on the host side, and DSH's interface language preference only lives in the native shell's IPC bridge, which no host service can read.

So `auto` reads the host process's own regional settings (`Intl`): a Chinese environment gets the Chinese description, everything else gets English. If your system is Chinese but you want English (or the reverse), pin it with this setting.

## Known limitations

- The separator row's title keeps the host's wording and cannot read "truncated"; rely on the badge next to it.
- The command name itself cannot be localised (same reason as above — it belongs to the host's `command` namespace).
- It applies to the current session only; there is no cross-session truncation.
- There is no automatic truncation (no token-threshold trigger).
- Reading a very long history back in one go still costs a lot of tokens; page it with `offset` / `limit`.

## How it works

DSH's model-visible surface is a projection folded from each message event's `surfaceOp`; the log itself is the append-only source of truth. Truncation appends a `user/message` carrying `surfaceOp: { op: 'replace', startSeq, endSeq }`, which drops the covered nodes off the surface while **their text stays in the log**. This is the same path DSH's own compaction takes.

It also writes a `compaction/start` … `compaction/end` pair: their summary renders the separator row, and the pair doubles as the host's compaction lock, so once `start` is written every failure path must write `end` or the session would stay locked.

## License

[MIT](./LICENSE)
