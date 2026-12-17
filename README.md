# pi-extensions

Personal extensions for [pi](https://github.com/earendil-works/pi-coding-agent), the coding agent by Earendil Works.

## Extensions

### account-mux

Switch pi's `auth.json` between multiple accounts and API keys across providers (Anthropic by default; any provider works for API keys).

Named credential profiles live in `~/.pi/agent/auth-profiles.json`, keyed by provider; a switch swaps that provider's entry of `~/.pi/agent/auth.json`. Pi re-reads `auth.json` when its file revision changes, so switches take effect immediately, even in running sessions. The active **anthropic** profile is shown in the status bar (`⇄ name`).

| Command | What it does |
|---------|--------------|
| `/account` | Pick a profile to switch to (all providers). |
| `/account <name> [provider]` | Switch directly. Searches all providers if `provider` omitted; errors if the name exists under more than one. |
| `/account add <name> [provider]` | Prompt for an API key, store it as a profile, and switch to it. `provider` defaults to `anthropic` — use e.g. `openai` for a Codex key. |
| `/account save <name> [provider]` | Snapshot the current `auth.json` credential for `provider` as a profile and mark it active. |
| `/account remove <name> [provider]` | Delete a stored profile. |
| `/account list [provider]` | List profiles (all providers, or one) with emails / key prefixes; marks the active one. |
| `/account whoami [provider]` | Ask the Anthropic API which account the live token belongs to (anthropic oauth only). |

Safeguards, all of which exist because OAuth tokens rotate on refresh and several pi sessions share one `auth.json`:

- Switching syncs the live (possibly rotated) credential back into the profile it belongs to first, guarded by an identity check against `api.anthropic.com/api/oauth/profile` so a foreign credential is never written into the wrong profile. A foreign credential whose account matches another stored profile is synced into that profile instead.
- Writes cooperate with pi's `auth.json.lock` so a switch cannot race a concurrent OAuth refresh.
- A file watcher detects when another process overwrites `auth.json` with a different account — long-running pi sessions started under the old account do this — warns (`⇄ name ⚠ other@email`), and keeps known-profile credentials fresh. Re-assert with `/account <name>`, or restart the stale sessions.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/account-mux.ts ~/.pi/agent/extensions/account-mux.ts
```

Then restart pi (or `/reload`). Bootstrap by logging into each account via `/login` and running `/account save <name>` after each, or `/account add <name> [provider]` to register an API key profile without `/login`.

### action-fusion

Extends Pi’s `edit` and `write` tools with an optional `then_run: { command, timeout? }` parameter to run a follow-up validation command in the same turn once the file mutation succeeds (eliminating edit→bash round-trips; 57.0% of clean Pi mutation turns / ~1,501 turns/month in local transcripts).

Unlike SoL-Pi’s raw `createBashToolDefinition` bypass, `then_run` routes through all local bash guards:
- Per-canonical-path sequential queue + post-mutation SHA-256 unchanged check
- `bash-duration` unit-bearing timeout & 2-minute foreground cap
- `local-parallelism-guard` pre-check
- `output-spill` (>16 KB spill-to-file)
- `grep-r-guard` advisory warnings

Disable with `PI_ACTION_FUSION=off`.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/action-fusion.ts ~/.pi/agent/extensions/action-fusion.ts
```

### bash-background

Run shell commands detached and wake the agent when they produce output or finish.

Tools:

| Tool | What it does |
|------|--------------|
| `bash_background({ command, timeout, description? })` | Spawn detached, capture combined stdout+stderr to a logfile, return immediately. Wake once on exit or timeout. |
| `monitor({ command, description?, silenceWarning? })` | Spawn detached and wake on new output in coalesced batches, plus once on exit. Warns once if it stays silent. |
| `background_stop({ id })` | Tree-kill a running job by id. |
| `background_list()` | List live jobs. |

Use `bash_background` for finite long jobs like builds/tests, and `monitor` for streaming commands like dev servers or `tail -F`. `bash_background` requires a unit-bearing timeout such as `"30m"` or `"2h"` (maximum `24h`); bare numbers are rejected. `monitor` remains unbounded until stopped or the session shuts down. While the agent is busy, monitor output stays in one bounded extension-local batch; it is delivered after the agent settles, or discarded if the monitor is stopped first. This prevents uncancellable follow-up messages from accumulating in Pi's input queue.

A `monitor` wakes only on **new output**, so one whose filter never matches is silent forever and
reads exactly like a healthy quiet run — the agent waits on a notification that cannot arrive. After
10 minutes with no output at all, a live monitor therefore wakes **once** to say so and to suggest
checking the pattern against what the source actually emits. It is advisory: the job is not stopped
or altered, since a genuinely idle source is legitimate. Tune with `silenceWarning` (`"5m"`, or
`"off"` for a source that is meant to be quiet for long stretches); bare numbers are rejected, as
with `bash_background`'s timeout. The timer starts at spawn, so a very short window can fire while
a slow process is still booting.

Logs use random exclusive files with mode `0600`. They remain readable for 24 hours after completion and are then removed; stale logs are also cleaned on extension startup.

#### Install

Symlink into pi's global extensions directory:

```bash
ln -s /path/to/pi-extensions/extensions/bash-background.ts ~/.pi/agent/extensions/bash-background.ts
```

Or install this repo as a pi package:

```bash
pi install git:github.com/fl4p/pi-extensions
```

Then restart pi (or `/reload`).

### bash-duration

Overrides pi's built-in `bash` tool so timeout values require explicit units:

```json
{ "command": "python -m unittest", "timeout": "90s" }
```

Accepted units are `ms`, `s`, `m`, and `h`. Bare numbers are rejected, preventing confusion between tools that interpret numeric timeouts as seconds or milliseconds. Foreground commands are capped at two minutes (the default when no timeout is given); a request for longer is rejected with a pointer to `bash_background`, and a command that hits the foreground timeout says the same. Use `bash_background` for longer jobs.

#### Install

Symlink into pi's global extensions directory:

```bash
ln -s /path/to/pi-extensions/extensions/bash-duration.ts ~/.pi/agent/extensions/bash-duration.ts
```

Or install the repo as a pi package. The extension is included in `package.json` and loads automatically:

```bash
pi install git:github.com/fl4p/pi-extensions
```

Then restart pi (or `/reload`).

### claude-code

Registers the official, unmodified Claude Code CLI as a Pi model provider.
After reloading, open `/model`, choose provider `claude-code`, and select one of:

- `default` — use Claude Code's configured default model (no `--model` flag)
- `fable` — invoke Claude Code with `--model fable`
- `sonnet` — invoke Claude Code with `--model sonnet`
- `opus` — invoke Claude Code with `--model opus`

Pi's conversation, tool definitions, and tool results are sent
to `claude -p` on stdin for every provider request. Each semantic Pi message is
a separate stream-JSON text block, preserving an exact unchanged prefix as the
history grows so Anthropic's automatic prompt cache can reuse it across fresh
CLI processes. Changing models or rewriting/compacting earlier history starts a
new cache prefix. Provider accounting metadata and opaque reasoning signatures
are not forwarded.

Claude returns structured text and Pi tool calls; Pi executes those calls in
its normal agent loop. Claude Code's normal coding tools (`Read`, `Bash`, `Edit`,
etc.) are disabled. The JSON-schema interface still uses Claude Code's internal
`StructuredOutput` mechanism; Pi alone executes the advertised coding tools.
The CLI also runs with `--safe-mode`, which preserves auth and model selection
while disabling user/project hooks, plugins, MCP servers, skills, and CLAUDE.md
loading. The subprocess therefore cannot perform hidden customization-driven
edits or commands outside Pi's visible tool loop.

Every request starts a new, non-persisted CLI process. It is spawned directly
with `shell: false` and never with `--bare`, so it uses its normal local Claude
Code authentication, including a logged-in Anthropic subscription. The
extension never reads or copies Claude credentials.
The child environment disables Claude Code's background session-title request
and other nonessential network traffic, so the full Pi prompt is sent only for
the actual provider request. It also requests Claude Code's minimal system
prompt, suppressing the normal coding-agent instruction bundle; Claude Code's
small SDK identity and subscription-billing markers remain on the wire. Fable
also adds a short reporting-accuracy rule that Claude Code 2.1.260 provides no
supported switch to remove. This integration requires a Claude Code release
with `--safe-mode`, `--permission-prompts`, `--system-prompt-file`, and
`--include-partial-messages`; the streaming path was smoke-tested with 2.1.318.
The executable defaults to `claude`; set `CLAUDE_CODE_EXECUTABLE` when it is
installed elsewhere. Requests default to five minutes and are capped at 30
minutes, 4 MiB of serialized input, and 1 MiB each of stdout/stderr. Abort,
timeout, or excessive output terminates the complete subprocess group.

Pi's system instructions are combined with the adapter instructions and passed through
`--system-prompt-file`, not embedded in the user message. The file lives in a private
temporary directory, has mode `0600`, and is removed after success, error, or cancellation.
Conversation history, tool definitions, and request options still travel as JSON text
blocks on stdin; conversation roles remain serialized data.

`--include-partial-messages` enables incremental display of leading text blocks from
Claude's `StructuredOutput` arguments. Native commentary and native tool arguments are
not displayed as answers. Tool calls, and text following a tool call, wait for the
validated terminal result. Displayed text is provisional: a failed request or a final
response that contradicts the preview produces a Pi error, never an executable tool
call. CLI responses without partial events still use the buffered fallback. Upstream
buffering can cause deltas to arrive in a burst.

The provider is text-only because the Claude Code print interface does not
accept Pi's in-memory image blocks. Binary image data is omitted from cross-
provider history with an explicit placeholder.

Install this extension alone:

```bash
ln -s /path/to/pi-extensions/extensions/claude-code.ts ~/.pi/agent/extensions/claude-code.ts
```

Or install this repository as a Pi package; `package.json` loads the extension
automatically:

```bash
pi install git:github.com/fl4p/pi-extensions
```

Authenticate the official CLI first (`claude`), then restart Pi or run
`/reload`. Select the provider through `/model`; no `claude_code` tool is
registered.

### persistent-history

Makes pi's `<up>`/`<down>` editor prompt history persist across sessions and restarts.

pi keeps prompt history in memory on the `Editor` component. On startup it rebuilds that history from the *current session file*, so the history is per-session and never survives as a global, cross-session history. This extension seeds the editor from a JSON file on startup and writes new submissions back, so arrow-up recalls prompts across sessions and restarts.

History is stored at `~/.pi/agent/editor-history.json` (most-recent-first, capped at 100 entries). Concurrent sessions merge under a lock, and updates use atomic mode-`0600` replacement.

#### Install

Symlink the file into pi's global extensions directory:

```bash
ln -s /path/to/pi-extensions/extensions/persistent-history.ts ~/.pi/agent/extensions/persistent-history.ts
```

Or, as a pi package (resolves via the `pi.extensions` field in `package.json`):

```bash
pi install git:github.com/fl4p/pi-extensions
```

Then restart pi (or run `/reload`).

#### Notes

- Composes with other editor-replacing extensions: it wraps whatever factory is already registered via `getEditorComponent()`. For the persistence override to be effective, this extension must be the outermost editor wrapper — load it *after* any other `setEditorComponent()` extension.
- Only acts in TUI mode (`ctx.mode === "tui"`).
- Persists only on real keystroke-driven submissions, not on the initial session-restore rebuild, so resuming a session does not pollute the global history file with that session's messages.

### turn-timer

Shows how long the last agent turn took in the TUI status bar.

Records a timestamp at `agent_start` and, at `agent_end`, renders the elapsed time (e.g. `⏱ 42.3s` or `⏱ 2m5s`) as a dim status entry. The status is cleared when the next turn starts.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/turn-timer.ts ~/.pi/agent/extensions/turn-timer.ts
```

Then restart pi (or `/reload`).

### skill-reread

Re-anchors skill knowledge after compaction.

Pi loads skill bodies (SKILL.md and reference files) as ordinary `read` tool results, so compaction summarizes them away. Long agentic sessions then operate on summarized memory of API names and CLI flags and regress into invented-interface guess-loops (observed: six consecutive invented pcbnew attributes in one PCB-design run, all post-compaction).

On each compaction the extension scans the active session branch for skill files that entered context — successful `read` tool calls on paths under a skills directory, and `/skill:name` expansions (whose `<skill ... location>` header carries the exact path wherever the skill lives) — and injects a context-visible message listing them, instructing the agent to re-read before relying on any interface they document. For threshold/manual compactions the message is appended without continuing the agent run; overflow-retry compactions deliver it with the retried turn. Skill files read via bash (`cat`/`grep`) are not tracked.

Note for benchmarking/eval work: this actively helps the model — record its presence as part of the harness condition.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/skill-reread.ts ~/.pi/agent/extensions/skill-reread.ts
```

Then restart pi (or `/reload`).

### auto-continue

Nudges the agent when a run ends with a contentless turn.

Pi treats any assistant turn without a tool call as the end of the run and goes idle without warning. Providers produce such turns mid-task: `stopReason: "length"` with the whole token budget spent inside thinking (observed twice from GLM-5.3-Flash, at both 16k and 32k caps), and `stopReason: "stop"` with an entirely empty content array (observed once from the same serving at the context-window edge). Each one silently strands an unattended session until a human types "continue".

On `agent_settled` (fired only after the run, automatic retries, and post-run compaction have all finished) the extension inspects the final assistant message on the active branch. If it stalled — `length` or `stop` with no tool call and no non-whitespace text — it sends a continue message (`customType: "auto-continue"`, visible in the session file) that triggers a fresh run.

Recovery is two-stage, calibrated against a captured GLM-5.3-Flash stall payload (Fireworks, 2026-09-03). Because pi must drop thinking-only stalled turns from provider history (no content, no tool calls), the model never sees its own overflowed reasoning and restarts the full plan from scratch every turn — a loop that no output budget fixes (the identical request given 131,072 tokens still burned 100% of them as reasoning). Stage 1: length-stalls get an action-forcing nudge — the reasoning was discarded, don't re-derive the plan in-head, emit one small tool-call step, persist plans to files (replay: 302 reasoning tokens instead of 32,768, then a productive tool call). Stage 2, from the second consecutive stall (`forceToolCallFrom`, default 2): the recovery run's first provider request gets `tool_choice: "required"` via `before_provider_request` (replay: 1,393-token turn ending in a clean tool call). The injection is one-shot, applies only to OpenAI-completions-style payloads carrying function tools with no explicit tool_choice (Anthropic-style payloads are skipped — `{type:"any"}` conflicts with extended thinking), is consumed only when actually applied (a tool-less compaction request passes through), and is disarmed by human input or a healthy settle.

Deliberately out of scope: `error` (pi's retry layer owns errors), `aborted` (the user pressed ESC), length-stops that did emit text (truncated but visible output — a human should judge it), and any stall a user message has already answered. Consecutive auto-continues are capped at 3; the cap resets on a productive turn end or human input (`interactive`/`rpc` — extension-sourced input does not rearm it), and at most one injection is sent per started run. While another run is live, a compaction is in flight, or a human's prompt is between `input` and its `agent_start` (the pre-prompt compaction window), it skips without queuing — skipping is the fail-safe direction.

Note for benchmarking/eval work: this actively helps the model — an unattended session survives stalls a bare harness would not. Record its presence as part of the harness condition and count its injections as run events.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/auto-continue.ts ~/.pi/agent/extensions/auto-continue.ts
```

Then restart pi (or `/reload`).

### kb-push

Pushes the relevant `~/dev/kb` index lines into the session when a bash command touches a domain's tooling.

The knowledge base is pull: every harness loads a stanza telling the agent to read `~/dev/kb/INDEX.md` before deriving a claim, and nothing makes it do so (observed: four wrong hypotheses on a silent ESP32-S3 while a kb note described the exact symptom). Claude Code closes the gap with a PreToolUse hook, `~/.claude/hooks/kb-push.sh`; pi reads no Claude Code hooks.

On every bash `tool_call` this extension runs that same script with Claude Code's hook JSON on stdin, keyed by session id `pi-<id>`, and injects any `additionalContext` it returns as a `kb-push` custom message. The trigger table (`esptool`, `pio`, `chirpstack`, …) and the once-per-domain-per-session stamps live only in the script, so there is one copy of the rule. The message is steered: it arrives after the batch's tool results and before the next model call, without an extra model call. (`triggerTurn: false`, as skill-reread uses, would be wrong here — mid-run pi appends such a message outside the running loop's context.) If another extension terminates the batch, the queued message still costs one follow-up model call.

The extension never blocks or edits a command. The script gets 2 s (it takes ~20 ms); a missing script, timeout, non-zero exit, or unparseable output means no message. On a machine without the script it does nothing.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/kb-push.ts ~/.pi/agent/extensions/kb-push.ts
```

Then restart pi (or `/reload`).

### ctx-exec-timeout

Supplies the default `timeout` that context-mode's exec tools lack on pi. A `ctx_execute` / `ctx_execute_file` / `ctx_batch_execute` call that omits `timeout` is unbounded at **every** layer under pi, so one hung command blocks the turn until the session is killed — measured 2026-09-10, a recursive `grep -rn` over `~/dev` sat for 75 minutes with no tool result and Esc doing nothing.

Three deliberate upstream decisions compose into that hang: context-mode's `resolveExecTimeout()` returns undefined for every host except Antigravity CLI (on the premise that "every other host enforces its own RPC timeout"), its executor arms no timer when the timeout is undefined ([#406](https://github.com/mksglu/context-mode/issues/406) — long builds must not be cut off), and context-mode's own pi adapter (`build/adapters/pi/mcp-bridge.js` — not pi code) forwards `tools/call` with `Number.POSITIVE_INFINITY` ([#643](https://github.com/mksglu/context-mode/issues/643)) while dropping the `AbortSignal` pi hands it, so cancelling never reaches the child either. Upstream: [#959](https://github.com/mksglu/context-mode/issues/959) (bug), [PR #1147](https://github.com/mksglu/context-mode/pull/1147) (a per-host default), [PR #1029](https://github.com/mksglu/context-mode/pull/1029) (the cancellation half).

The fix lives here rather than in a patched bundle because `pi update` and every context-mode release overwrite `~/.pi/agent/npm/node_modules/context-mode` wholesale. An explicit `timeout` in the tool arguments is honored by context-mode 1.0.169 and by the PR #1147 branch (the two versions checked), so supplying it from our side survives updates and is narrower than editing their code.

Budget: 10 minutes per call, matching PR #1147, which clears the 2–5 minute test suites and builds that #643 protected. A timeout the model passes itself is never overridden — unless it exceeds 2^31-1 ms, which `setTimeout` would wrap to a ~1ms delay, so it is replaced by the default. `CTX_EXEC_DEFAULT_TIMEOUT_MS=<ms>` retunes the budget and `CTX_EXEC_DEFAULT_TIMEOUT_MS=off` disables the extension; an unusable value falls back to the default rather than to "unbounded".

**`ctx_batch_execute` is cut silently, so the cut is announced.** Released context-mode spends an explicit timeout as a *shared* budget across a serial batch (concurrency omitted or 1), and a truncated batch still reports `Executed N commands`: a killed command renders as `(no output)`, later ones never run, and the skip markers are indexed but never returned. The serial budget is therefore scaled by command count (capped at 30 minutes), and when an injected batch budget is used up the extension appends a notice to the tool result telling the model the output may be incomplete and how to re-run it. With concurrency > 1 the budget already applies per command and is not scaled. A batch the model gave its own `timeout` gets no notice — that budget is the caller's to judge.

Known limits:

- **Not redundant once upstream ships PR #1147.** That PR makes a host default apply per command in a serial batch, but only when the call carries no `timeout` — so while this extension is active, batches keep the older shared-budget semantics, and upstream's `CONTEXT_MODE_DEFAULT_EXEC_TIMEOUT_MS` has no effect. Remove this extension (or at least its batch branch) when a context-mode release includes that fix.
- **Sub-agents with an explicit extension list skip it.** A child pi launched with `--no-extensions` plus explicit `--extension` paths — which the subagent extension does when an agent definition declares `extensions:` — loads only those paths. Any such agent that also loads context-mode must list `ctx-exec-timeout` too. No agent definition on this machine does that as of 2026-09-11.
- **The injected budget is invisible in the TUI and the session file**, which show the arguments as the model sent them. It surfaces in context-mode's own timeout error (`Execution timed out after 600000ms`) and in the batch notice.

Verified in a live pi session (pi 0.84.3, context-mode 1.0.169): with an 8s budget a `sleep 300` call returns `Execution timed out after 8000ms`; with the extension off, a 20s `sleep` runs to completion rather than being cut at 8s; at the real default a legitimate 20s command is untouched; and with an 8s budget plus `background: true` the call detaches after 8s and returns success instead of hanging.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/ctx-exec-timeout.ts ~/.pi/agent/extensions/ctx-exec-timeout.ts
```

Then restart pi (or `/reload`).

### ctx-slim

Shrinks context-mode's tool schemas in every provider request. context-mode 1.0.169's 11 tools carry docs-page descriptions (philosophy, WHEN / WHEN NOT / RETURNS sections, worked examples, ranking internals): 7,307 tokens (Qwen3.5 tokenizer) of a 29.7k-token "hi" request, captured 2026-10-23 with pi 0.84.3 against `local-inference/mock_endpoint.py`. With the extension the six remaining tools take 2,171 tokens.

- **Five maintenance tools are removed from the payload:** `ctx_doctor` and `ctx_stats` (still available as `/ctx-doctor` and `/ctx-stats`), `ctx_upgrade` (`pi update` does it), `ctx_insight` (opens a hosted dashboard) and `ctx_purge` (destructive). pi still has them registered, so a call to one is blocked in `tool_call`.
- **The other six get short descriptions.** Parameter types, enums, defaults and `required` lists are unchanged; only description strings are replaced.
- **Drift guard:** a tool is rewritten only when its parameter names exactly match the table. A release that adds, renames or drops a parameter keeps that tool's original schema.

It rewrites the payload in `before_provider_request` (OpenAI chat and responses, Anthropic and Google tool shapes) rather than patching the bundle, which `pi update` overwrites. The rewrite is deterministic, so prompt caches keep working. `CTX_SLIM=off` disables it.

The package's `ctx-*` skills (about 700 more tokens, mostly slash-command wrappers for the removed tools) are not touched here; filter them in `settings.json` with `{"source": "npm:context-mode", "skills": ["skills/context-mode"]}`.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/ctx-slim.ts ~/.pi/agent/extensions/ctx-slim.ts
```

### grep-r-guard

Non-blocking warning appended to `tool_result` when a shell tool (`bash`, `bash_background`, or shell `ctx_execute`) runs slow/wasteful patterns:

- **Recursive shell grep** (`grep -r`/`-R`, `egrep`/`fgrep`/`ggrep`, `--recursive`, `-d recurse`, `find ... -exec grep`, `find ... | xargs grep`) — ignores `.gitignore`; suggests the `grep` tool, `rg`, or `git grep`.
- **Unbounded `find`** (without `-maxdepth <= 4` or `-prune`) — ignores `.gitignore`; suggests `fd`, the `find` tool, or `-maxdepth`/`-prune`.
- **`sleep` polling** (`>= 5s`) — wastes wall-clock time and turns; suggests `bash_background` or `monitor`.

Across 10,503 local agent sessions (Claude Code, Pi, OpenCode, Codex), 100% of explicit grep timeouts (53/53) were shell `grep -r` (51) or `find -exec grep` (2) in Pi — zero timeouts occurred on `rg`, `git grep`, or dedicated grep tools.

Pure in-memory shell tokenization (~4 µs/call), ignores `rg`, `git grep`, non-recursive `grep`, bounded `find`, short settle sleeps (`< 5s`), and quoted mentions, and fires on both successful and timed-out runs.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/grep-r-guard.ts ~/.pi/agent/extensions/grep-r-guard.ts
```

### output-spill

Zero-schema-overhead spill-to-file guard for oversized tool results (`bash`, `bash_background`, `grep`, `fetch_content`, `get_search_content`). Registers no tools and adds no prompt tokens.

- Below threshold (default `16 KB`; tune with `PI_OUTPUT_SPILL_BYTES` or disable with `PI_OUTPUT_SPILL=off`), returns immediately without allocating.
- Above threshold, writes the full output to `/tmp/pi-output-spill/<id>.txt` (`0700` dir, `0600` file) and returns head (~2 KB) + tail (~2 KB) plus omitted/total byte & line counts and the exact path in one go so the agent can inspect with `rg` or `read({ path, offset, limit })`. For failed calls, the omitted middle contributes up to 1.5 KiB of numbered excerpts. Compiler diagnostics and exception messages get space before repeated errors and surrounding context. Successful calls show at most one diagnostic line, so a log search can still surface an error. Source references like `raise ValueError(...)` and `pytest.raises(...)` do not trigger excerpts.
- Never spills `read` (so agents can inspect spilled files), preserves non-text blocks (images), appends a 1-line advisory hint on whole-file `read` results >20 KB without `offset`/`limit`, falls back to the original output if writing fails, and prunes spill files older than 24 h on `session_start`.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/output-spill.ts ~/.pi/agent/extensions/output-spill.ts
```

### compaction-economics

Zero-schema-overhead prompt-cache rewrite-debt gate for proactive threshold compaction. Registers no tools and adds no system-prompt tokens.

Borrows the cache rewrite-debt breakeven formula from NVlabs/SoL-Pi (`economics.ts`) without `update_plan` or `agent_settled` abort/resume choreography, so it never collides with `auto-continue` or `bash-background`.

- On `session_before_compact`, **never** cancels `manual` (`/compact`), `overflow`, `willRetry: true`, or any compaction at/above the hard context ceiling (`contextTokens >= contextWindow - hardReserveTokens`, default `16,384` tokens).
- Fails open on missing or malformed usage, model, or pricing metadata.
- On proactive `threshold` compactions while comfortable headroom remains, derives the provider's `cacheWriteReadRatio` directly from `ctx.model.cost` (e.g. Anthropic `12.5x`, OpenAI `10x`, Fireworks/DeepSeek `50x`, local zero-cost / no-cache models `1x`) and cancels (`{ cancel: true }`) when prompt-cache rewrite debt (`postCompactionTokens * max(0, ratio - 1)`) cannot break even over the remaining request horizon (accounting for carried debt, subsequent-compaction margin `1.5x`, and a 2-turn post-compaction cooldown).
- Disable with `PI_COMPACTION_ECONOMICS=off`, or tune with `PI_COMPACTION_HARD_RESERVE_TOKENS`, `PI_COMPACTION_HORIZON_REQUESTS`, and `PI_COMPACTION_CACHE_RATIO`.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/compaction-economics.ts ~/.pi/agent/extensions/compaction-economics.ts
```

### hide-tools

Deactivates the tools named in `PI_HIDE_TOOLS` (comma-separated) with `pi.setActiveTools`, at session start and before every agent turn. pi then also drops their prompt lines and refuses calls to them. Unset or empty hides nothing.

Used for pi-memory's ten store-maintenance tools: `memory_status`, `memory_check`, `memory_repair`, `memory_refresh`, `memory_dream`, `memory_review`, `memory_maintain`, `memory_list`, `memory_why` and `memory_recall_feedback`. They cost 1,322 tokens per request and were called 74 times in all of the Mac's pi history (measured 2026-10-23). All of them remain available to the user as `/memory-*` commands.

#### Install

```bash
ln -s /path/to/pi-extensions/extensions/hide-tools.ts ~/.pi/agent/extensions/hide-tools.ts
export PI_HIDE_TOOLS=memory_status,memory_check,memory_repair,memory_refresh,memory_dream,memory_review,memory_maintain,memory_list,memory_why,memory_recall_feedback
```

## Development

```bash
npm install
npm test
npm run typecheck
```

## License

MIT

## Archived

`archive/` holds `google-search` and `block-web-search`, retired 2026-11-21: pi-web-access `web_search` now uses Serper directly (`~/.pi/web-search.json`: `provider: serper`), so neither the replacement tool nor the blocker is needed.
