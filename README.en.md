# dsh-session-excerpt

[简体中文](./README.md) | **English**

**[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin: move older conversation out of the model's visible context to save tokens, while the session history stays intact and the removed content can be read back on demand.**

Context grows with the conversation, so every turn resends the history before it. DSH's built-in `/compact` replaces old content with a summary, which is lossy. This plugin takes a different route: **it only removes content from the model-visible surface — not a single byte is deleted from the log.** Sessions can still be forked, resumed, replayed and exported, and the model can read the original text back through a tool when it actually needs it.

## Features

- **Nothing is deleted**: truncation only changes what the model sees. The log stays append-only and fully replayable.
- **Two entry points**: the `/excerpt` command, or the "✂ Truncate" button under any finished answer. Both run the same host implementation.
- **Precise marker**: a separator row marks where the cut happened, plus a badge on that turn saying the conversation above was truncated from the context.
- **Recall on demand**: the `session_excerpt_recall` tool offers a status listing, keyword search, time ranges and neighbour expansion. Nothing is read unless asked, so it costs tokens only when used.
- **Stays off the boundaries**: endpoints automatically skip the system prompt and fall back to cuts that never split a tool call.

## Usage

### Slash command

```text
/excerpt                     truncate using the saved floor (system prompt only by default)
/excerpt --upto <seq>        truncate up to a specific surface node, inclusive
/excerpt --floor system      floor: after the system prompt (default)
/excerpt --floor prompt      floor: after the workspace instructions (AGENTS.md and friends)
/excerpt --floor at:<seq>    floor: keep up to this node
```

### Truncation floor

The floor means "keep up to this node": everything before it stays, everything after it leaves the model context.

| Floor | Kept through | When to use it |
|---|---|---|
| `system` | the system prompt | the default — behaves like starting a fresh context |
| `prompt` | the workspace instructions | project rules at the top of the session must stay |
| `at:<seq>` | a message you pick | the opening discussion itself matters |

Setting a floor does **not** truncate; it only records the boundary. The "✂ Truncate" button does the cutting. The floor is persisted with the session (as a `plugin:session-excerpt/floor` log record), survives restart, fork and resume, and takes no model context.

In the UI, the "⌗ Set floor" button sits left of "✂ Truncate" in each finished answer's action row; open it and pick one of the three floors.

**The prompt floor merges repeated injections.** When a workspace instruction file changes, `dsh-agent-instructions` appends the **complete new content** and the older copy stays in context. With this floor the plugin first merges the injections of each file into one up-to-date section at the baseline position, then truncates what follows — so the model sees exactly one current copy. If the merge cannot be done, nothing is merged: the floor moves past the newest injection and the result says so. Extra tokens are preferable to feeding the model stale rules.

**In-history routes are refused.** Some model routes append a changed system prompt in the middle of the history instead of replacing it in place. Any prefix truncation there would leave a stale prompt behind, so the plugin refuses with an explanation and asks you to `/compact` first.

### Button

The action row under every finished answer has two buttons: "⌗ Set floor" and "✂ Truncate". The truncate button opens a confirmation dialog that spells out "OK will truncate this message and everything before it".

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

1. **Separator row** (position-exact): rendered by the host from the compaction events, landing on the cut. Its **title wording is the host's own "compacted" phrasing and cannot be changed by this plugin**.
2. **Truncation badge** (custom wording): a badge on that turn reads that the conversation above was truncated from the context, distinguishing a truncation from a compaction.

Together they answer both "where" and "what".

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

> For the first 24 hours after a release, pnpm skips a version that is too new and resolves nothing. Name the version instead: `dsh plugin --profile <profile> add dsh-session-excerpt@0.1.0`.

Then enable the row on the Plugins page and restart DeepSeek Harness — the client half is a browser module, so refresh the page once too.

**Installing from source**: clone the repository, then use the Plugins page → **Add plugin** → choose that directory. That registers both the dependency and the bundle in one step.

The CLI works too, but it only does half the job:

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-session-excerpt
```

That command just forwards the dependency to pnpm. **Sitting in `node_modules` does not make DSH load it** — what actually decides is `dsh.profile.bundles` in the profile's `package.json`; without that entry the plugin silently never loads and nothing is reported. So afterwards, enable the `dsh-session-excerpt` row on the Plugins page.

Requires DSH **0.2.2-rc.5 or newer, below 0.3.0**. Outside that range DSH skips the plugin with a diagnostic instead of running it incompatibly.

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
