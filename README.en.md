# dsh-session-excerpt

[简体中文](./README.md) | **English**

**[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin: keep only what the model needs through on-demand excerpting, moving non-essential content out of the model-visible context to avoid the higher cost and attention drift of an overly long context while retaining the context that matters. Removed context stays in the local session and can be recalled with a tool whenever needed.**

Excerpting always keeps the system prompt and, by default, also keeps the user instructions (AGENTS.md / CLAUDE.md; this can be turned off) to protect the input cache. If the beginning of a conversation holds important information (such as tools, environment details or user requirements), set the truncation floor (anchor) to keep that context and the input cache intact.

## Features

- **History is never deleted**: truncation only changes what the model sees. The local session content stays unchanged and can be fully replayed.
- **Two kinds of entry points**: the `/excerpt` and `/carry` slash commands, or the "Set floor", "Truncate" and "Carry" buttons under each completed answer.
- **Truncation notice**: every successful truncation leaves a visible "✂ 上下文已截断" notice in the chat stating how many items were cut, the covered seq and local time ranges, roughly how many tokens were cut, and whether the latest instructions were kept; a summary of the latest truncation also stays in the status dock below the composer and is not hidden when a chat process group is collapsed. Truncations and floors that end on a completed answer also get boundary markers below that answer (see "On-screen notices"). When truncation is triggered from the Truncate button, a toast also reports the result at the top.
- **Recall on demand**: the `session_excerpt_recall` tool offers a status listing, keyword search, time ranges and neighbour expansion. It reads the raw log payload first, unaffected by projections over the model-visible copy.
- **Stays off the boundaries**: endpoints automatically skip the system prompt and fall back to cuts that never split a tool call.
- **Carry**: `/carry` or the "Carry" button（延续重组）under each finished answer copies the currently retained context into a new session and opens it — the reverse of a branch (it keeps the lower half), leaving the original session untouched. Each answer's button uses that answer as its cutoff, copying only up to and including it; `/carry` with no arguments copies the whole currently retained context, and `/carry --to <seq>` names a cutoff node explicitly.

## Usage

### Slash command

```text
/excerpt                          truncate using the saved floor
/excerpt --upto <seq>             truncate up to a specific surface node, inclusive
/excerpt --anchor <seq>           set an anchor: keep up to this message
/excerpt --anchor none            clear the anchor
/excerpt --keep-prompt on|off     whether to merge and keep the user instructions (default on)
/carry                           carry: copy the currently retained context into a new session
/carry --to <seq>                carry: keep only up to the given surface node (inclusive)
```

### Truncation floor

The floor is made of two independent settings: a **keep user instructions** switch and an optional **anchor**. The system prompt is always kept and has no switch.

**The anchor: keep up to a message.** Click "⌅ Set floor" under any finished answer to pin the boundary there; click again to clear it. Setting an anchor validates on the spot — pointing at a message that is no longer in context fails immediately instead of at truncation time. After it is set or moved, a dashed boundary marker "⌅ 截断上限 · 保留到此回答" appears live below that answer. This marker only covers the closing answer of a turn; a hand-typed `/excerpt --anchor <seq>` pointing at another surface node does not render it (the header's "Jump to floor" still works).

| Setting | What truncation does |
|---|---|
| switch on, no anchor | truncate after the system prompt — keep the system prompt and the merged user instructions, clear the rest of the conversation |
| switch on, with an anchor | leave the head untouched and truncate after the anchor |
| switch off | no merge, no instructions kept; whatever is cut gets re-injected by the host next turn |

**The switch: keep user instructions** (on by default). When AGENTS.md / CLAUDE.md changes, `dsh-agent-instructions` appends the **complete new content** and the old copy stays in context. With the switch on, the plugin merges the injections of each file into one up-to-date copy: with no anchor it writes the merged copy back to the baseline (the kept prefix is only the system prompt plus instructions, so the cache cost is negligible); with an anchor the head is untouched and the difference from the baseline is appended after the checkpoint (the cache prefix before the anchor is fully hit). If merging fails, it handles the failure conservatively and says so in the result.

Setting a floor does **not** truncate; it only writes a `plugin:session-excerpt/floor` log record that survives restart, fork and resume and takes no model context.

**Appended system prompt updates can be truncated normally.** Adding tools to an existing session (and similar changes) can cause a system prompt section (such as `tools:sdk`) to be appended to the history as an incremental update instead of replacing the whole prompt in place. Truncation handles the selected range normally; the `compaction/summary` written by the transaction makes DSH rebuild the complete system prompt from the current tools and prompt sections before the next model request and clear the appended system update nodes, so no stale prompt is left behind.

### Button and header controls

- Under every finished answer: "⌅ Set floor" (shown as "⌅ Floor set" once chosen), "✂ Truncate" and "Carry".
- At the top of the session page: the "User instructions: keep / don't keep" switch and "⇥ Jump to floor" (hover shows the turn, click scrolls there).
- After a button-triggered action succeeds (truncate, carry, or set/clear the floor), a toast at the top reports the result for about 8 seconds. Slash commands typed by hand and the header's "User instructions" switch do not raise this toast; they leave a command result row in the chat instead (a successful truncation row is the "✂ 上下文已截断" notice).
- Buttons dim and sink while pressed and go semi-transparent while a command runs.

### Carry

Copies the part that is **still retained in the model-visible context** into a new session as its opening, then opens the new session (the reverse of a branch, which keeps the upper half). The original session is never modified.

- **Cutoff position**: the "Carry" button under an answer uses that answer as its cutoff — only the retained dialogue up to and including that answer is copied; anything after it is left behind. `/carry` with no arguments still copies the whole currently retained context; `/carry --to <seq>` explicitly names the cutoff surface node (seq is the visible-context node number, not a round number; `/excerpt --upto` cuts through a node, while `--to` keeps through it). Choosing a cutoff only affects this copy: the original session is not truncated, and no floor or checkpoint is written. If the cutoff splits a tool call, everything that can be kept is kept; invalid call blocks / orphan results across the cutoff are dropped and counted in the success text.
- **What is copied**: real user prompts, assistant replies (thinking, text and tool-call blocks) and tool results. Tool calls are re-paired by `callId`; fragments without a complete pair are dropped and counted in the result (e.g. "丢弃 2 条不完整片段").
- **What is not copied**: system prompts, user instructions (AGENTS.md and friends), injected messages such as time, skill catalogs or runtime reminders, and truncation checkpoints. The new session injects its own, so it continues cleanly from the retained part instead of carrying stale reminders.
- **Title and origin**: the new title is "original title（延续重组）"; a `plugin:session-excerpt/carry` record at the end of the new log keeps the source session id (never enters the model context). Message ids and tool-call ids are freshly generated; attachment references reuse the global attachment store, so images and files still resolve.
- **Entry and confirmation**: the "Carry" button under each finished answer opens a confirmation dialog that states the cutoff ("up to this answer"), then creates the session and switches to it automatically. The `/carry` slash command (with no `--to`, it copies the whole retained context) runs directly without a dialog; typed by hand it cannot switch the client layout, so the new session appears in the sidebar, and you can open it from there.
- **Preconditions**: only when the current turn is idle and no compaction lock is held. If there is no dialogue to carry (only system prompt, injections or checkpoints) or every fragment is incomplete, the command fails with a clear error and creates nothing.
- **Version**: carry relies on the host's `sessionData`, `agents.createFromData` and `workspaceRegistry`; it has been tested on DSH 0.3.0-rc.4. On older hosts that lack these services or methods (for example 0.2.2-rc.5 has neither `sessionData` nor `agents.createFromData`), `/carry` returns an explicit unsupported-version message; other features are unaffected.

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

**Recall returns the original log text**: it reads the raw event payload first — `data.message` for assistant, system, developer and tool-result events, or `data` for user messages — rather than the model-visible copy that a projection may have rewritten. Even if another projection hides or replaces reasoning, images or text with a notice, the original content is still returned while the source event remains in the log: earlier reasoning appears as `[思考] ...`, and tool calls keep their original arguments (both the current `arguments` field and the legacy `argsRaw` are supported). Only legacy logs without a standard raw message shape fall back to the host-derived message.

**Locating results**: every hit carries a `#seq`. Pass it back as `cursor` to read the `before` / `after` neighbours.

**Other arguments**: `offset` for paging, `limit` for the page size (defaults to the plugin config, must be greater than 0). `before` and `after` are capped at 100.

Nothing is read unless asked; you pay only for the window you request. The tool is concurrency-safe, so the model may call it several times in one turn.

**The two modes cannot be mixed**: `cursor` (expansion) and `query` / `from` / `to` (search) must be separate calls; passing both is an error. In `cursor` mode the range is decided by `before` / `after`, so `limit` / `offset` do not apply and are rejected if passed.

**Performance**: the search is one linear scan over the session log, with no index — a millisecond-to-low-tens-of-milliseconds range (roughly 10 ms for a 20,000-message session, varying with the machine and data shape). Each message body is capped by `recallMaxChars`, so hitting a huge system prompt cannot blow up the output.

**Bad arguments never fall back silently**: invalid `scope`, `limit ≤ 0`, negative `before` / `after`, unknown arguments, an empty `query` (`""` or just `|`), and the mode conflict above are all rejected with an explanation. When `before` / `after` / `limit` exceed their cap, they are clamped and the result says so.

**Result line format**: top-level result lines start at column 0 with `[#seq]`; newlines inside a message body are indented by four spaces. Recalled history that itself contains `[#N]` therefore cannot be confused with a result line, and the output is safe to parse line by line.

**No silent fallback when nothing matches**: the tool says "nothing matched" and suggests loosening the keyword, dropping the time bounds, or switching `scope`. A bad `cursor` or an unparsable time also produces an error, and the hint branches on the current `scope` (it will not tell you to try `all` when you are already there).

## On-screen notices

**Truncation notice**: every successful truncation leaves a standalone "✂ 上下文已截断" notice in the chat history, stating how many items were cut, the covered seq range and local time range (to the second), roughly how many tokens were cut, whether the latest instructions were kept, and noting that the full history is retained locally; earlier successful truncations get the same treatment. The new range fields are written only into new checkpoints; old checkpoints in existing sessions stay unchanged. The command-result notice sits where the truncation command occurred (at the latest end of the conversation, inside the collapsible process group), not as a divider inserted between older messages. When truncation is triggered from the "✂ Truncate" button, a short toast at the top repeats the result for about 8 seconds; a `/excerpt` command typed by hand does not raise that toast.

DSH 0.3.0-rc.4 collects command nodes that follow a completed turn into a collapsible process group, so the full notice inside that group is hidden while the group is collapsed. A summary of the latest successful truncation therefore also stays in the status dock below the composer: it shows "✂ 上下文已截断" with the result (ellipsized when long, with the full text on hover) and remains visible after a refresh or restart. Expand the group to see the full notice where the command occurred.

**Boundary markers (completed-turn footer, Option A)**:

- **Truncation boundary**: when the latest successful truncation's `endSeq` equals the closing answer seq of a completed turn (satisfied by the "✂ Truncate" button and `/excerpt --upto <closing answer seq>`), that answer's footer shows a solid "✂ 截断边界到此" marker with the truncation summary.
- **Floor marker**: when the latest `plugin:session-excerpt/floor` record in the host log has a valid `at` equal to a completed turn's closing answer seq (satisfied by the "Set floor" button under each answer), that answer's footer shows a dashed "⌅ 截断上限 · 保留到此回答" marker explaining "之后的内容才会在截断时移出当前上下文". Setting a floor removes nothing, so it must not say "already truncated".
- **Source and updates**: both markers are derived from the current session's host event window (`plugin:session-excerpt/floor` records and `compact-checkpoint` events with the plugin's summary prefix and `surfaceOp.op === 'replace'`), not from the localStorage mirror updated by buttons. They therefore appear, move and disappear live for buttons, hand-typed `/excerpt`, clearing or moving a floor, and new truncations; after a refresh they remain as long as the event window contains those records. Only the latest record is shown, so old boundaries are not stacked; if one answer is both the latest truncation end and the current floor, both markers can appear.
- **Limit**: markers are positioned only at `TurnTailOwnerProps.seq` (the closing answer). If `/excerpt --upto` or `/excerpt --anchor` points at a user message, tool result, injected node, non-closing assistant message, or the middle of a turn, no boundary marker is rendered; the command-result notice, dock summary and header jump remain available. Covering those positions would need a separate extension (Option B).

Setting or clearing the truncation floor, failed commands and other `/excerpt` commands still render as ordinary command rows and do not become truncation notices. For command-triggered compactions such as these, DSH 0.3.0-rc.4 renders neither a collapsible compaction row nor a turn-tail badge in the chat.

## Behaviour notes

- Truncation changes only what the model sees; the session log is untouched, so fork, resume, replay and export keep working.
- Endpoints automatically skip the system prompt and fall back to cuts that never split a tool call.
- Truncation requires an idle turn, and is refused while a compaction is already running.
- Running it again when only the previous checkpoint remains is refused, instead of overwriting it.

## Install

Published on npm, so install it directly:

```sh
dsh plugin --profile <profile> add dsh-session-excerpt
```

> For the first 24 hours after a release, pnpm skips a version that is too new and resolves nothing. Name the version instead: `dsh plugin --profile <profile> add dsh-session-excerpt@0.3.3`.

Then enable the row on the Plugins page and restart DeepSeek Harness — the client half is a browser module, so refresh the page once too.

**Installing from source**: clone the repository, then use the Plugins page → **Add plugin** → choose that directory. That registers both the dependency and the bundle in one step.

The CLI works too, but it only does half the job:

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-session-excerpt
```

That command just forwards the dependency to pnpm. **Sitting in `node_modules` does not make DSH load it** — what actually decides is `dsh.profile.bundles` in the profile's `package.json`; without that entry the plugin silently never loads and nothing is reported. So afterwards, enable the `dsh-session-excerpt` row on the Plugins page.

Requires DSH **0.2.2-rc.5 or newer, below 0.4.0** (0.3.0-rc.4 is tested). Outside that range DSH skips the plugin with a diagnostic instead of running it incompatibly.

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

- The command name itself cannot be localised (same reason as above — it belongs to the host's `command` namespace).
- It applies to the current session only; there is no cross-session truncation.
- There is no automatic truncation (no token-threshold trigger).
- Reading a very long history back in one go still costs a lot of tokens; page it with `offset` / `limit`.

## How it works

DSH's model-visible surface is an independent projection folded from each message event's `surfaceOp`; the log itself is the append-only source of truth. Truncation appends a `user/message` carrying `surfaceOp: { op: 'replace', startSeq, endSeq }`, which drops the covered nodes off the surface while **their text stays in the log**. This is the same path DSH's own compaction takes.

It also writes a `compaction/start` … `compaction/end` pair: the pair doubles as the host's compaction lock, so once `start` is written every failure path must write `end` or the session would stay locked. These events carry `sourceCommandId`; DSH's chat view does not render a collapsible compaction row for command-triggered compactions. The command-position notice is carried by the "上下文已截断" notice described above, and the footer boundary markers by the "Boundary markers" section.

## License

[MIT](./LICENSE)
