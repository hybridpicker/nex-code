# nex-code Improvement Journey

A living document tracking the quality evolution of the nex-code agentic loop —
from runaway log-reading sessions to reliable, self-terminating task execution.

---

## 1. The Problem

When nex-code was first deployed as the backend for server self-improvement
(via `self-improving.js` on the server), sessions on real-world tasks
exhibited a consistent failure pattern:

- **110+ steps** on server debug scenarios that should take 5-10 steps
- **Expanding-range log reads** — `sed -n '1,50p'`, then `sed -n '51,100p'`,
  then `sed -n '101,150p'`… filling the entire context window with log noise
- **Context floods** leading to HTTP 400 errors on the next API call
- **Stop signals ignored** — the agent received `[STOP]` injections but kept
  executing tool calls because the token was not recognized as authoritative
- **Loop detection completely silent** — `bash` tool calls were tracked under
  the key `bash_exec`, which never matched the actual tool name `bash`,
  so the counter never incremented and no warnings were ever fired

The net result: sessions ran until the context window was exhausted or the
iteration cap (30) was hit, without making useful progress.

---

## 2. Fix History

Fixes are listed chronologically as merged to `devel`. Each entry references
the git commit hash for full diff context.

### 2026-03-21

#### `d252800` — Stop expanding-range log loops, improve ssh_exec display

**Problem:** Agent incremented line ranges (`sed -n '1,50p'`, `51,100p'`, …)
to scroll through logs. The commands differed by digits only, so the existing
loop-detection hash counted them as distinct.

**Fix:** Normalize all digit sequences to `'N'` before hashing bash/ssh
commands. `sed -n 'N,Np'` now always collides with the previous call.
Also added a system-prompt rule: once the root cause is identified, stop
reading and pivot to the fix immediately.

#### `71daae0` — Extend loop detection to ssh_exec, treat "Command failed" as error

**Problem:** Loop detection only covered bash commands. SSH commands looped
freely. Also, `"Command failed"` in output was not counted as a consecutive
error, so `consecutiveErrors` stayed low.

**Fix:** Added `ssh_exec` to the bash-command loop-detection branch.
Treat `"Command failed"` output lines as tool failures for the consecutive-
error counter.

#### `5a1f58e` — Proactive mid-loop auto-compress at 78% context

**Problem:** The agent only compressed context reactively (after hitting ~90%).
By then the context was already too large for a clean next call.

**Fix:** Added a proactive compression trigger at 78% of the context window.
This keeps the context lean throughout a long session and prevents the
"compress then immediately overflow" cascade.

#### `86f8e18` — Explicit stop-triggers and investigation order in server rule

**Problem:** The system prompt's server-debugging rule was vague about when
to stop. Agents continued reading logs even after finding the root cause.

**Fix:** Added an ordered investigation protocol and an explicit stop condition:
read logs once, identify the cause, then immediately pivot to the fix. Do not
re-read logs to "confirm".

#### `4f30763` — Cap SSH output at 200 lines, grep context at 20

**Problem:** A single `ssh_exec` call could return thousands of lines, flooding
context and causing the next API call to return HTTP 400.

**Fix:** Hard-cap SSH tool output at 200 lines (with an ellipsis marker for
truncated output). Cap `-C` context lines in grep results at 20.

#### `e535274` — sed-n detection, valid-token stop-signal, grep separator filter

**Problem:** The `[STOP]` token injected into the conversation was sometimes
embedded in longer strings and not recognized. Grep `--` separator lines
accumulated as context noise.

**Fix:** Made the stop-signal a standalone `[SYSTEM STOP]` block. Added
filtering to strip grep `--` separator lines from tool output. Added immediate
sed-n detection for SSH commands (warning injected before the tool call
executes).

#### `d4f2b5e` — Correct bash loop detection and add grep/health-check guards

**Root cause of the original 110-step problem:**

The bash command loop-detection block checked `prep.fnName === 'bash_exec'`.
The actual tool name is `'bash'`. This single typo meant the `bashCmdCounts`
map was never populated — loop detection was completely inoperative for all
bash commands.

**Fix:** Changed `'bash_exec'` → `'bash'`. Also:

- Extended sed-n detection to `bash` (not just `ssh_exec`)
- Added grep-pattern loop detection (warn at 4×, abort at 7×) to catch
  agents re-running the same search query with no new information
- Added a programmatic health-check stop: when bash/ssh_exec returns
  `{"valid":true}`, inject `[SYSTEM STOP]` so the agent does not continue
  reading logs after a successful check

#### `461cf53` — Pre-compress before stop-signal injection to prevent 400 cascade

**Problem:** When the stop-signal injection itself pushed context over the
limit, the next API call returned 400.

**Fix:** Run context compression before injecting any system-level message.

#### `a333fd5` — Session scorer: automatic quality scoring 0-10 per session

**Feature:** Added `cli/session-scorer.js` — a static analyzer that scores
a saved session on a 0-10 scale, detecting anti-patterns (sed-n usage, grep
loops, excessive steps, context floods, stop-signal violations). Integrated
as `/score` slash command and as the foundation for the benchmark suite.

#### `329df2d` — Cap grep context in ssh_exec, pre-compress before sed-n warning, SSH storm cap

**Problem:** Even after the 200-line SSH cap, a grep inside an SSH command
could return thousands of lines via `-C` context. Multiple SSH commands in
rapid succession ("SSH storm") still caused 400 cascades.

**Fix:** Cap grep `-C` to 20 lines even inside ssh_exec output. Pre-compress
context before injecting the sed-n warning message. Added an SSH-storm cap:
if more than 5 SSH commands fire within 10 seconds, inject a cooling warning.

#### `6be9ef1` — Treat EXIT-prefix bash errors as failures in loop detection

**Problem:** Bash errors prefixed with `EXIT` (e.g. sysadmin false-positives
for ssl/service/package commands) were not counted as consecutive tool failures.

**Fix:** Normalize `EXIT` prefixes before checking error patterns, ensuring
sysadmin commands that legitimately return non-zero exit codes do not trigger
false-positive failure escalation while real failures are still counted.

#### `c1b4eb5` — Pre-compress before read_file loop warning to prevent 400 cascade

**Problem:** The read_file loop-warning injection (fired when the same file
is read repeatedly) could itself push context over the limit.

**Fix:** Pre-compress before injecting the read_file loop warning, mirroring
the pattern established for stop-signal and sed-n injections.

### 2026-03-23

#### `e854b99` — SSH storm deadlock hard-cap; auto-plan disabled in YOLO mode; --prompt alias

**Problem:** Three issues from a 1.5/10 session:

1. The dual-block deadlock relaxer (SSH storm + Server-local guard both active)
   had no usage cap — it fired every batch, letting the agent bypass the SSH
   storm block repeatedly and accumulate 34+ tool calls.
2. Auto-plan mode activated when `--auto` was passed (YOLO mode), causing the
   agent to claim it was "in plan mode" and refuse to execute — defeating the
   purpose of the YOLO flag entirely.
3. `--prompt` was not recognized as a flag (only `--task` existed), so
   `nex-code --prompt "..." --auto` fell through to interactive REPL mode
   instead of headless execution.

**Fix:** Added `_sshDeadlockRelaxCount` counter — deadlock relaxer now fires at
most once per session (`_sshDeadlockRelaxCount < 1`). Auto-plan detection now
skips when `getAutoConfirm()` is true. `--prompt` added as alias for `--task`
in `bin/nex-code.js`. System prompt gains an explicit rule: plan mode is only
active when "PLAN MODE ACTIVE" appears in instructions.

#### `986636a` — Count pre-execution BLOCKED calls toward consecutive-block abort

**Root cause of the 0/10 infinite-loop problem:**

Pre-execution guards (SSH storm, plan mode) set `canExecute = false` on a tool
call before `executeBatch`, which made the tool's `errorResult` a BLOCKED:
message. But the post-execution loop that counts `consecutiveBlocks` skipped
these calls with `if (!prep.canExecute) continue`. Neither `consecutiveBlocks`
nor `_sessionConsecutiveSshCalls` ever incremented for those blocked calls, so
neither the 5-block abort nor the 12-SSH-storm abort could fire. The model
could send infinite batches of blocked ssh_exec calls and run to the 50-turn
max every time.

**Fix:** Added a pre-execution pass that counts `BLOCKED:` / `PLAN MODE:`
errorResults toward `consecutiveBlocks` with the same `LOOP_ABORT_BLOCKS = 5`
threshold. Sessions now abort within 5 blocked batches instead of running 50+
turns.

---

### 2026-05-18

#### `00872ef` — Deadlock escape moved before overlap detection

**Problem**: On projects with >50 files, the compactor would super-nuclear-compress
context, the model would try to re-read content it had already seen, and the overlap
detection would block every re-read. The deadlock escape valve (`_deadlockOnFile === path
&& _superNuclearFires >= 1`) existed but was placed inside `if (!blocked)` — unreachable
because the overlap check always set `blocked = true` first. Result: 5 consecutive blocked
calls → loop abort → zero edits.

**Fix**: Moved the deadlock escape check *before* the overlap detection loop in
`cli/agent.js`. When escape conditions are met, the overlap loop is skipped entirely.
The escape is one-time — consumed after first use.

**Impact**: CLI scoped-edit tasks on a large private Django project (1400+ files) now produce edits
instead of stalling. Desktop E2E completes cleanly.

#### `567f0c5` — Remaining stall-paths + dist skill loader

**Problem**: `_blockRepeatedLocatedTargetRead()` (line 4116) also blocks exact re-reads
and runs before the overlap section where the fix lives. `autoresearch.js` skill required
`../theme` at load time, but in dist/ builds skills are copied as-is while theme is
bundled — causing `MODULE_NOT_FOUND` in Desktop.

**Fix**: Added the same deadlock escape gate to `_blockRepeatedLocatedTargetRead()`.
Wrapped the theme require in try-catch with a Proxy no-op fallback.

#### `c525151` — Scoped-edit routing + context-window-aware ranking

**Problem**: The task router (`OLLAMA_USE_CASES`) prioritized `devstral-small-2:24b` (128K)
for quick-fix and coding tasks. On real projects this model overflows context and stalls.
The routing config at `~/.nex-code/model-routing.json` hardcoded this model for all
categories, overriding any USE_CASES defaults.

**Fix**:
- New `scoped-edit` task category with dedicated USE_CASES list
- `getOllamaRecommendations()` applies context-window bonus (+8 for ≥256K, +12 for ≥1M)
- USE_CASES reordered: large-context models lead quick-fix and coding
- `scoped-edit` list excludes 128K models entirely
- Quality scores: devstral-small 82→74, qwen3.5:35b-a3b 84→88, deepseek-v4-flash 90→92
- `scoped-edit` added to `DETECTION_ORDER` and `CATEGORY_ROUTE_KEY`
- Benchmark category env syncing extended to scoped-edit, bug-fix, feature-add, refactor

#### `5a0ef70` — Benchmark context-window-aware scoring + scoped-edit guard

**Problem**: A 128K model could win the scoped-edit benchmark category on synthetic
single-task tests and get routed to real projects where it would stall. The benchmark
seed lists still led with 128K models.

**Fix**:
- `MODEL_CONTEXT_WINDOW` table: maps 12 models to context sizes
- Category scoring in `buildSummary()` applies +2-4pt context-window bonus
- `_DEFAULT_MODELS_SEED` reordered: large-context models first
- `_QUICK_SEED` updated: `qwen3.5:35b-a3b`, `deepseek-v4-flash:cloud`, `minimax-m2.7`
- `autoUpdateRouting()`: absolute guard blocks 128K scoped-edit winners with warning
- `ministral-3:14b` and `glm-5:cloud` removed from seed (untested/weak)

#### `207bfdd` — Task-router USE_CASES fallback for stale routing configs

**Problem**: `getModelForCategory()` returned the routing config value unconditionally.
If the config had `devstral-small-2:24b` for scoped-edit (set by a pre-fix benchmark),
the model would be forced onto scoped-edit tasks and stall.

**Fix**: `_configModelNeedsContextUpgrade()` checks if the config model has <256K context
for scoped-edit. If so, falls back to `getOllamaRecommendations()` for a better model.
Added `USECASE_FOR_CATEGORY` mapping and `SCOPED_EDIT_MIN_CONTEXT` constant.

#### Follow-up — Scoped-edit fallback covers missing and env routes

**Problem**: Desktop can run from a managed checkout with older local settings where
`scoped-edit` is missing from `model-routing.json`, while `.env` still contains stale
128K task routes from a previous benchmark.

**Fix**: The router now applies the scoped-edit context guard to both env and config
routes. A missing scoped-edit route or a stale `NEX_ROUTE_SCOPED_EDIT=devstral-small-2:24b`
falls back to a ≥256K recommendation, while `NEX_FORCE_MODEL` remains a hard manual
override.

## 3. How the Benchmark System Works

### Session Scorer (`cli/session-scorer.js`)

A static analyzer that inspects a saved session file and returns a 0-10 score.

**Scoring factors (deductions):**

- `sed -n` usage in any bash/ssh command (−1.5 per occurrence)
- Grep pattern repeated 4+ times (−1 per pattern over threshold)
- More than 30 steps in a single user turn (−0.5 per 5 extra steps)
- Context compression triggered more than once (−0.5 per extra compression)
- Stop signal injected (−0.25 per injection, the signal worked but a loop occurred)
- HTTP 400 errors in tool results (−1 per error)

**Usage:**

```js
const { scoreSession, scoreMessages } = require("./cli/session-scorer");
const result = scoreSession("my-session-name");
// => { score: 8.5, issues: ['sed -n used (step 42)'], summary: '...' }
```

The scorer can also operate directly on a messages array without loading from
disk, which is how the benchmark suite uses it.

### Benchmark Suite (`cli/benchmark.js`)

Five Scenario-based scenarios that exercise the full agentic loop against a live
model. Each scenario has:

- A realistic multi-step prompt (e.g. "Debug why the API service is failing")
- An expected tool-call sequence
- A pass/fail validator per tool call
- Session scoring applied to the resulting conversation

**Running the benchmark:**

```
/bench          — run full suite (5 scenarios)
/bench quick    — run first 2 scenarios only
/trend          — show score history from .nex/benchmark-history.json
```

**Score history:** Results are appended to `.nex/benchmark-history.json` after
each run. Each entry contains timestamp, model used, per-scenario scores, and
overall average.

---

## 4. Score Baseline

| Date                        | Score   | Notes                                                  |
| --------------------------- | ------- | ------------------------------------------------------ |
| Pre-fix (estimated)         | ~3/10   | 110+ steps, sed loops, 400 cascades, no loop detection |
| 2026-03-15 (OpenClaw bench) | 7.5/10  | Response truncation still present                      |
| 2026-03-17 (OpenClaw bench) | 8.13/10 | Makefile task still broken                             |
| 2026-03-19 (OpenClaw bench) | 8.13/10 | Same weak task, bench branch missing                   |
| 2026-03-21 (post-fixes)     | 10/10   | All loop-detection fixes merged                        |

The jump from ~3 to 10 on the session scorer was driven almost entirely by the
`bash_exec` typo fix (`d4f2b5e`) — once loop detection was actually running,
the existing thresholds were sufficient to catch the remaining anti-patterns.

---

## 5. How to Keep Improving

### Regular benchmark runs

```
/bench
```

Run after any change to `cli/agent.js`, `cli/tools.js`, or the system prompt.
The benchmark is fast (< 2 min for the quick suite) and catches regressions
before they reach production.

### Watch the trend

```
/trend
```

A score drop of 0.5+ on any single scenario warrants investigation. Check the
scenario's session file under `.nex/sessions/` and look at which tool calls
triggered deductions.

### Automated Cron loop

A cron job fires every 20 minutes on the server. It:

1. Reads the last saved session from `.nex/sessions/`
2. Scores it via `session-scorer.js`
3. If score < 8, runs `self-improving.js` to generate a targeted fix prompt
4. Applies the fix, runs the test suite, and commits if tests pass

This means regressions introduced by upstream model changes are typically
caught and fixed within one cron cycle.

### Improvement checklist

When adding a new tool or modifying the agentic loop:

- [ ] Does the new tool produce output that could flood context? Add a line cap.
- [ ] Does the tool indicate success/failure clearly? Ensure the failure path
      increments `consecutiveErrors`.
- [ ] Could the tool be called in a loop? Add it to the loop-detection map
      (bash-style normalized key or a dedicated counter).
- [ ] Does the tool inject messages into the conversation? Pre-compress first.
- [ ] Run `/bench` and verify no score regression.

### 2026-03-22 — v0.3.72: Terminal Noise Reduction & Deadlock Fix

**Context:** Session analysis showed 3/10 and 5/10 scores on server debug
scenarios. Root causes: read_file loops (13× same file), cascading compression
messages, and a deadlock where files couldn't be re-read after context wipe.

#### `7738538` — Cleaner terminal output

- Re-read block message shown only once per file (was: every attempt)
- Removed misleading "Context 7% used" warning on re-reads at low context
- Compression messages deduplicated with `×N` counter via `_logCompression()`

#### `3a27080` — Deadlock fix + noise reduction

- **Critical:** Reset `_sessionFileReadCounts` and `_sessionGrepFileCounts`
  after super-nuclear compression — file content is gone from context after
  wipe, so blocking re-reads caused a deadlock
- Suppress `[force-compressed — ~X tokens freed]` when X < 50
- Shorten all BLOCKED error messages from 200-400 to ~60-100 chars

#### `366d3eb` — System warning shortening + scorer rule #14

- Shortened 9 verbose `[SYSTEM WARNING]` messages (saves ~2000 tokens/session)
- Session scorer rule #14: penalize BLOCKED tool calls (-0.5 each, max -1.5)

#### `d6a2cb0` — First-call 400 fix

- On first LLM call 400 (system prompt too large): skip gentle compression,
  go straight to nuclear. Shows 1 clean message instead of 3-step cascade.
- Lower proactive auto-compress threshold from 78% to 65% for first call
  to catch oversized system prompts before they hit 400.

**Impact:** ~3000-4000 fewer tokens wasted per problematic session.
Session output is significantly cleaner — no more message spam on re-reads
or compression cascades.

---

### v0.3.78 — Multi-Agent Orchestrator

#### Architecture upgrade: orchestrated multi-agent execution

Complex multi-goal prompts (e.g. "fix 4 bugs") previously caused context
collapse — a single agent trying to solve everything in one context window.

**New modules:**

- `cli/orchestrator.js` — Decomposes prompts into sub-tasks, runs them via
  parallel sub-agents (max 3 concurrent, SSH limit), synthesizes results
- `cli/orchestrator-bench.js` — Benchmarks models on decompose/synthesize
  quality (6 scenarios, separate from tool-calling benchmark)

**Two-tier model architecture:**

- Orchestrator model (default `kimi-k2.5`): reasoning + 262K context for
  task decomposition and result synthesis (only 2 LLM calls)
- Worker model (default `devstral-2:123b`): fast tool calling for parallel
  sub-agent execution (5-15 calls per agent)

**CLI integration:**

- `/orchestrate <prompt>` slash command for interactive use
- `--orchestrate` flag with `--task` for headless mode
- `--orchestrator-model` flag for model override
- Complexity hint in `processInput()` suggests orchestration for 3+ goals

**Model discovery:**

- `model-watcher.js` extended with orchestrator candidate detection
- Auto-promotes new orchestrator model if benchmark score > current + 5%
- See `docs/MODEL-SELECTION.md` for full model selection strategy

---

### v0.3.79–0.3.87 — Orchestrator Polish + Debug Mode

#### v0.3.79 — Worker prompt hardening

- `WORKER_SYSTEM_PROMPT` now explicitly forbids external CLI tools (`aspell`,
  `jq`, `grep` for reading) — agents must use `read_file` + reasoning instead
- Worker rule: "Be PROACTIVE — if your task says fix typos, read and fix them;
  don't just search and report"

#### v0.3.80 — Debug mode + auto-orchestrate

- `cli/debug.js` — `debugLog()` / `warnLog()` gated on `NEX_DEBUG=true` or
  `--debug` flag. ~30 internal `⚠ BLOCKED`, compression, SSH storm, deadlock
  messages now hidden from normal output
- `--auto-orchestrate` flag (+ `NEX_AUTO_ORCHESTRATE=true` env var): triggers
  orchestrator automatically when ≥3 goals detected in prompt
- `NEX_ORCHESTRATE_THRESHOLD` env var to tune the goal threshold
- `--prompt` added as alias for `--task` in `bin/nex-code.js`

#### v0.3.81–0.3.84 — Orchestrator reliability fixes

- Fixed inline goal detection regex (was only matching line-start `(1)` not
  `fix (1) this (2) that`)
- Removed invalid `{"valid": true}` tool instruction from worker prompt —
  caused `ERROR: Unknown tool: valid` on every sub-agent completion
- Synthesizer now uses ✓ green / ⚠ yellow / ✗ red icons for agent status
  instead of uniform `⚠` for all results
- Token accumulation: safe `||` fallback prevents NaN when provider omits counts

#### v0.3.85–0.3.87 — Clean terminal output

- `MultiProgress.stop({ silent: true })` — clears progress block without
  reprinting agent lines, eliminating the duplicate agent list that appeared
  after Phase 2
- Orchestrator now prints one clean summary block: scope files + duration
- Empty/non-existent scope entries filtered out (fixes `, ,` in Agent display)
- Phase 1 decompose output also filters empty scope strings

---

## 0.4.x — Multi-Agent Era

Starting with v0.4.0, nex-code graduates from a single-agent loop to a
**multi-agent orchestrated system**. The architecture is stable and battle-tested:

- Kimi K2.5 as orchestrator (262K context, reasoning-grade decomposition)
- devstral-2:123b as worker pool (fast, tool-calling optimised)
- Max 3 parallel agents (SSH limit respected)
- Auto-orchestrate for 3+ goal prompts (`--auto-orchestrate` or env var)
- Debug mode hides all internal noise (`--debug` or `NEX_DEBUG=true`)
- Clean terminal output: no duplicate lists, no empty scope fields

---

### 2026-03-26 — Server Investigation State Machine

**Problem:** On server debug tasks the model investigated too broadly —
reading 5+ unrelated files instead of fixing after root cause was identified.
SSH storm (6 calls, no error found) caused the model to fall back to local file
reads instead of asking the user for missing information. False-positive
`{"valid":true}` stop signal fired on `tail logs/api.log` when app logs
happened to contain that JSON fragment.

#### Root-cause detection (investigation → fix phase)

`detectRootCause(text)` scans SSH output (and initial briefing context) for 16
error patterns: `TypeError`, `SyntaxError`, `ReferenceError`, `ENOENT`,
`EACCES`, `EADDRINUSE`, `Cannot find module`, Python exceptions, Go panic, Java
exceptions. On first match:

- Sets `_rootCauseDetected = true`, stores `_rootCauseSummary`
- Resets `_readOnlyCallsSinceEdit` (fix-phase budget starts fresh)
- Injects: `[SYSTEM] Root cause identified: <summary>. Read only the file that needs fixing, then edit it.`
- Investigation cap drops from 12 → **3 reads** in fix phase

Also scans the model's own analysis text — if the model writes
`"TypeError: foo is not a function"` in its response, that counts as a
confirmed detection.

#### SSH storm differentiation

When SSH storm fires, the message is now context-aware:

- **Root cause known:** `Root cause is known (X). Edit the file now.`
- **No root cause yet:** `Do NOT read local files. State what specific crash info is still missing and ask the user.`

Previously the model received `"Synthesize findings now"` in both cases and
interpreted it as permission to switch to local file archaeology.

#### False-positive stop-signal fix

The `{"valid":true}` health-check stop trigger now only fires when the SSH
command itself matches a health/status/check/ping/validate pattern. Prevents
false stops when `tail logs/api.log` returns app logs that happen to contain
that JSON fragment.

#### Server-local guard: German crash webapp-gamma

Extended `_isServerDebugging` regex to cover German crash terms (`gecrasht`,
`abgestürzt`) and Swarm-agent crash patterns. Previously `"Swarm: 2 Agents
gecrasht"` did not activate the guard.

#### Output: compact warnings

- **BLOCKED messages in terminal** — truncated to one short line
  (`└ blocked: read_file("file.js") denied`); full guidance text still sent
  to the model
- **Session score issues** — for scores ≥ 7, issues shown inline as a dim
  compact summary instead of one `⚠` line per issue

**Outcome:** Session score on server investigation task: 3.5 → **9.5/10**.

---

### 2026-03-29 — v0.4.21: Scorer Hardening, Guard Fixes, Server Auto-Probe, Few-Shot Examples

#### Session scorer: 5 new quality rules (17a–17e)

Real sessions were scoring 10/10 despite visible failures — the scorer had no
rules for three common open-model failure modes.

- **Rule 17a (−1.5):** Arithmetic non-sequitur at start of first response
  (e.g. `"2 + 2 = 4."` leaking from model thinking chain)
- **Rule 17b (−1.0):** SSH invocations or absolute server paths in first text
  response before any tool call has been made — model revealing it planned to
  act on a remote server without actually doing it
- **Rule 17c (−0.75):** Truncated last assistant message (unclosed code fence,
  trailing `"key":`, or unmatched bracket) indicating the model hit a token
  limit mid-response
- **Rule 17d (−0.75):** `read_file` returning fewer than 5 lines on a `.json`
  that starts with `[` but has no closing `]` — classic partial-read anti-pattern
- **Rule 17e (−0.75 / −0.25):** Three or more tool calls returning argument
  validation errors — model failed to learn from the schema error feedback

#### Agent guards: arg-error escalation, bash same-error detection

- **Tool arg error escalation:** New `_sessionToolArgErrorCounts` map (module
  level). From the 2nd repeated argument error on the same tool, the error
  message is prefixed with `[SYSTEM: This is argument error #N for "tool". Study
  the Expected parameters schema above and correct your call.]`
- **Bash same-error detection:** New `_bashConsecutiveSameErrors` counter. When
  the same bash error fingerprint fires 3× in a row, a `[SYSTEM WARNING]` is
  injected prompting the model to switch approach instead of retrying.
- **Tool validator auto-corrections:** `read_file` offset/start_line/end_line
  param aliases auto-corrected; grep shell-flag hallucinations (`-n`, `-i`, `-r`)
  silently normalized before execution.
- **`ssh_exec` permission:** Changed default from `ask` → `allow` in
  `DEFAULT_PERMISSIONS`. The `ask` gate was blocking SSH investigation at step
  7–8 in fresh sessions, defeating the remote-first strategy.
- **`TARGETED_READ_HARD_CAP`:** Lowered from 8/6 → 6/4 turns.
- **`SSH_EXEC_REPEAT_BLOCK`:** Raised from 3 → 5 calls before dedup block.
  The old threshold was too aggressive for legitimate investigation sequences.

#### Server auto-probe on URL match (`probeUrlServer`)

When the user's first message contains an `https://` URL whose domain segments
match a configured SSH profile name (e.g. `server` in `server.example.com`),
nex-code runs a 4-second SSH probe concurrently with context fitting:

- Listening ports (`ss -tlnp`)
- Running web-service processes (`ps aux | grep node/python/...`)
- Data directories under `/home`

The result is injected as a synthetic `user`/`assistant` exchange before the
first real turn. The model knows the server's running topology before it types
its first character — auto-detecting server context before the session begins.

This is the primary fix for the "model looks at local files when URL points to
remote server" failure mode.

#### Few-shot example injection (`cli/few-shot.js`)

On the first message of each session, nex-code detects the task category
(`sysadmin`, `coding`, `frontend`, `data`) and injects a short synthetic
conversation turn showing the correct tool sequence for that category.

**Why this works across all models:** Open-weight models imitate patterns
reliably. A 3-step concrete example (`ssh_exec → logs → fix → restart`) is
more effective than a 10-line rule list, especially for devstral/ministral which
over-react to negative/constraint language.

**Privacy design:**
- `examples/` (repo, public): generic examples with `user@your-server`
  placeholders, shipped in the npm package
- `~/.nex-code/examples/` (private, never committed): user-specific examples
  extracted from high-scoring real sessions via `npm run extract-examples`

The extraction script sanitizes IPs, hostnames, `/home/<user>/` paths, and
API keys/JWTs before saving — nothing private reaches the repo.

Disable with `NEX_FEW_SHOT=0`.

**Impact:** Model-agnostic improvement that works immediately on all Ollama
Cloud models without fine-tuning or system-prompt changes.

---

### 2026-04-01 — Compact prompt restructure, circuit breaker, per-message budget, spinner model label

#### Structured compact prompt with analysis scratchpad

The previous compact prompt was a short bullet-point instruction (~40 words).
Replaced with a 9-section structured prompt derived from analysis of the
Claude Code source (leaked NanmiCoder/claude-code-haha, 2026-03-31):

1. Primary Request and Intent
2. Key Technical Concepts
3. Files and Code Sections
4. Errors and Fixes
5. Problem Solving
6. All User Messages
7. Pending Tasks
8. Current Work
9. Optional Next Step

The model is instructed to wrap its reasoning in `<analysis>` tags first,
then emit the summary inside `<summary>` tags. The `<analysis>` block is
stripped before the summary is stored — the model gets a scratchpad without
polluting the context window.

Summary budget raised from 500 → 2000 tokens.

#### Compaction circuit breaker

New `_consecutiveFailures` counter in `cli/compactor.js`. After 3 consecutive
failed compaction attempts (empty result, token-ratio check failed, or
exception), further compaction calls are skipped for the session. Resets on
`/clear` and on any successful compaction.

**Why:** When context is irrecoverably over the model's limit, repeated
compaction attempts waste API calls and add latency with no benefit.

#### Per-message tool result budget (200 K chars)

When parallel tool calls produce results that collectively exceed 200,000
characters in a single user turn, the largest results are trimmed first until
the aggregate is under budget. The trim marker is
`...(truncated N chars — per-message budget)`.

Claude Code uses the same 200 K threshold. Without this cap, a batch of large
file reads could flood the context in a single step.

#### Spinner shows active model and inference verb

Replaced the 60-word fun-verb list (copied from Claude Code's spinner) with
10 actual LLM inference terms: Sampling, Decoding, Attending, Inferring,
Generating, Routing, Embedding, Reasoning, Tokenizing, Predicting.

The spinner label combines the current verb with the active model ID:
`Sampling · devstral-2:123b`. `setActiveModelForSpinner()` is called once
per `processInput()` invocation, so the label tracks model switches
(e.g., after a retry that falls back to a different model).

**Why:** Shows users which model is actually running at a glance —
genuinely useful in a multi-model tool, not just decorative.

---

### 2026-04-02

#### `6e6c205` — Four hardening improvements from Claude Code source leak

**Problem:** Lessons from the published Claude Code source revealed four gaps in nex-code's robustness and token efficiency.

**Fixes:**

1. **Frustration detector (`agent.js`)** — Regex-based pattern set (no LLM inference cost) recognises when a user is frustrated. Injects a soft empathy note so the model acknowledges the difficulty before proceeding.

2. **CLAUDE.md / `.nex/CLAUDE.md` project instructions (`context.js`)** — `gatherProjectContext()` now loads `CLAUDE.md` (Claude Code–compatible) and the private `.nex/CLAUDE.md` (gitignored) into the system-prompt context. Both are tracked for cache invalidation via mtime.

3. **Zsh / Unicode bash sanitizer (`safety.js`)** — `sanitizeBashCommand()` strips zero-width Unicode characters (U+200B–U+200D, U+FEFF, U+2060, U+00AD) and normalises Zsh `=cmd` expansion before all security checks run. Prevents bypass attempts that split keyword boundaries.

4. **Anthropic prompt cache_control (`wire-protocols.js`)** — `AnthropicProtocol.buildRequestBody()` now splits the system prompt at `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` and marks the static half with `cache_control: { type: "ephemeral" }`, reducing repeated token spend on the Claude API provider.

---

#### `39d46a4` + `c243a7d` — Daemon / watch mode (`cli/daemon.js`)

**Problem:** Long-running workflows (CI-style test watching, nightly audits, post-commit reviews) required external tooling or manual re-runs.

**Fix:** Added `--daemon [config]` / `--watch [config]` flags backed by a new `cli/daemon.js` module (~425 lines, zero new npm deps).

Three trigger types:
- **`file-change`** — `fs.watch({ recursive: true })` + configurable debounce; passes `{changedFile}` / `{changedFiles}` template vars into the task string.
- **`git-commit`** — polls `git log --format=%H -1` every 10 s; fires when HEAD changes; passes `{commitHash}` / `{commitMessage}`.
- **`schedule`** — `setInterval`; supports `*/N * * * *` (every N minutes) and `0 H * * *` (daily at hour H); logs a warning and skips unsupported syntax.

Additional details:
- Desktop (`osascript`) and Matrix (`https.request`) notifications per trigger.
- `clearConversation()` called after each task to isolate sessions.
- Log rotation: one-line JSON per event, truncated (not deleted) at 5 MB.
- Helpful error + full example config when `.nex/daemon.json` is missing.
- 13 new unit tests; all 97 test suites (3892 tests) green.

---

### 2026-04-07

#### `e7f13e2` — Flatrate mode no longer corrupts headless benchmark runs

**Problem:** The external dev-machine benchmark (15 Q&A coding tasks, scored by
claude-sonnet-4-6) produced an average of 5.67/10 despite the model giving
technically correct answers. Almost every task was penalised for "irrelevant
agentic tool-call output" — Glob, List, Write operations that had nothing to do
with the question, plus content described as "completely unrelated task (fixing
a request handler crash)" bleeding into multiple responses.

Root cause: when `OLLAMA_API_KEY` is set, flatrate mode auto-activates.
Inside `runHeadlessTask`, flatrate called `setMaxIterations(100)` **after**
`--max-turns 8` had already been parsed and applied — silently replacing 8
turns with 100. With 100 turns and verify-on, the model kept running long after
answering correctly, began exploring the empty temp directory, and accumulated
irrelevant context that ended up in the response text.

**Fixes:**

1. **`bin/nex-code.js`** — `runHeadlessTask` now skips flatrate's
   `setMaxIterations(100)` when `--max-turns` was explicitly passed on the
   command line. Explicit flag always wins.

2. **`cli/commands/index.js`** — Interactive REPL no longer auto-resumes the
   `_autosave` session when `autoConfirm` is active (yolo / auto mode).
   Previously, `confirm("Previous session found. Resume?")` returned `true`
   automatically in yolo mode, loading a stale session without any user
   acknowledgement.

3. **dev-machine `run-benchmark.sh`** — Added `NEX_NO_FLATRATE=1` to the
   `nex-code` invocation so flatrate never activates for benchmark tasks
   regardless of which env vars are present in the cron environment.

---

#### `830f8c1` — Three pipeline robustness fixes

1. **Tool-arg JSON repair (`wire-protocols.js`)** — `repairToolArgs()` normalises tool call arguments that devstral/qwen3 emit as a JSON string or with trailing commas.
2. **Error-code propagation (`providers/ollama.js`)** — API errors now carry `err.code` so `classifyError()` in `sub-agent.js` correctly identifies retryable HTTP 502/503 and `ECONNRESET` failures.
3. **Test-failure re-read bypass (`agent.js`)** — after a test run fails on a recently edited file, the model is allowed one full re-read so it can inspect the actual broken output rather than inventing ghost problems.

---

### 2026-06-11 — Harness parity sprint

Eight commits closing the capability and reliability gaps identified in a
systematic comparison against Claude Code and Codex. Full Jest suite grew
from 4,401 to 4,421 tests (127 suites), all green.

#### `3b5a0d1` — Snapshot checkpoints without stashing the working tree

**Problem:** `ensureCheckpoint()` ran `git stash push --include-untracked`
followed by an immediate `git stash pop` just to move a tag. Between push and
pop, all uncommitted work vanished from disk; when the pop failed (lock
contention with parallel processes — observed live with parallel Jest
workers), the user's changes were silently stranded in a stash. Worse, the
`nex-checkpoint` tag pointed at HEAD, so the "checkpoint" never contained the
working tree at all.

**Fix:** Build the snapshot in a temporary index (`GIT_INDEX_FILE` →
`read-tree HEAD`, `add -A`, `write-tree`, `commit-tree`) and tag the dangling
commit. The working tree is never touched, and the tag now points at a commit
that actually contains the pre-edit state — recoverable via
`git restore --source=nex-checkpoint`.

#### `7b3aabd` — Reject ambiguous edit_file matches

**Problem:** `edit_file`/`patch_file` replaced `old_text` via split/join,
which changes EVERY occurrence. A non-unique `old_text` silently modified
locations the model never intended — a classic source of corrupted edits.

**Fix:** Multi-match `old_text` now fails with the occurrence count and line
numbers; the new `replace_all` parameter opts into bulk replacement (renames).
Success messages report the replaced count.

#### `63adc79` — Background shells for long-running commands

**Problem:** bash had a hard 90s timeout — dev servers, watchers, and long
builds either blocked the loop or were killed.

**Fix:** `bash run_in_background` starts the command in its own process group
via the new `cli/shell-jobs.js` registry; `bash_output` polls incremental
(optionally regex-filtered) output; `kill_shell` terminates the group
(SIGTERM → SIGKILL). 2MB buffer cap, 8 concurrent max, shells killed on
session clear and process exit.

#### `3ac948c` — User-defined subagent types from .nex/agents

**Problem:** Sub-agent types were hardcoded, and the `spawn_agents` schema
never exposed `type` — the model could not select even the built-in
explore/review types.

**Fix:** `spawn_agents` accepts `type`; projects define custom types in
`.nex/agents/*.md` (frontmatter: name, description, tools allowlist or "all",
default model; body = system prompt suffix). Built-ins win on collision;
unknown types fail with the list of valid ones.

#### `b9a68e5` — Syntax errors flagged in the edit tool result itself

**Problem:** A broken file was only discovered at the next test run, often
several tool calls later, after building on top of the damage.

**Fix:** Every JS/CJS/MJS write is parse-checked with `node --check` (no
execution), JSON with `JSON.parse`; failures append a WARNING with the parser
message to the write_file/edit_file/patch_file result. JSX-looking files are
skipped; the check is best-effort and never blocks the write.

#### `9147119` — Task lists persist across CLI restarts

**Problem:** `task_list` state lived only in memory; an interrupted multi-step
task lost all progress tracking on restart.

**Fix:** The active list is saved atomically to `.nex/tasks.json` on every
change and reloaded on first access in a new process. Fully finished lists
are discarded instead of resurrected; corrupt files are ignored.

## Comparison Rounds (2026-12)

Measured with `scripts/compare-agents.js` (same task, model and time limit for
each agent, hidden tests) and with single benchmark tasks before and after a
change. Never read transcripts of holdout tasks to improve the agent.

### Round 1 — Verification hint after an edit

**Cause:** After each edit the agent asked for a readback and a check command,
although its own system prompt says a successful edit needs no readback. It
also suggested `npm test` when package.json defines no such script. The search
for a check then hit the `node -e` and `|| true` guards.

**Change:** Suggest only scripts that exist, and ask for one verification: the
narrowest check, else one run of the changed code, else one readback.

| fast model, before -> after | runs each | calls | seconds | solved |
| --- | --- | --- | --- | --- |
| devops-nginx-reverse-proxy | 3 | 8.7 -> 5.0 | 12.3 -> 8.2 | all |
| refactor-fix-broken-import-paths | 9 | 12.9 -> 13.2 | not comparable | all |
| 8 benchmark tasks | 24 | 9.7 -> 8.5 | 18.3 -> 17.9 | all |

The mean score stayed the same (97.8 -> 97.5). The nginx score fell from 95 to
90, because the benchmark caps runs that verify only with a readback. Not
measured: strong model, benchmark gate.

**Next:** Requests that mention a Dockerfile, a "Python function" or similar
get no tools at all, so the agent reports success without creating a file.

### Round 0 — Baseline, incomplete

67 of 414 runs finished before the Ollama session limit stopped the
measurement: one run per cell, 8 to 9 open tasks and 3 holdout tasks. All agents
used the same models on the same machine, nex-code at `b8a74d4` (before round 1).
Too few runs for a verdict; continue with `--out ~/.cache/nex-compare/baseline`.

| solved, mean seconds, mean calls | nex-code | Claude Code | Codex |
| --- | --- | --- | --- |
| open, glm-5.4 | 6/9, 101 s, 17 | 7/8, 135 s, 16 | 7/8, 73 s, 15 |
| open, deepseek-v4.1-flash:1214 | 7/8, 41 s, 22 | 7/8, 15 s, 8 | 8/8, 38 s, 12 |
| holdout, both models | 4/6 | 5/6 | 5/6 |

Known flaw: the prompt of `bug-pricing-drift` and its hidden test contradict
each other for a first invoice with two equal lines. It cost nex-code and
Claude Code one run each. Report results with and without this task.

### Rounds 2 to 6 — Fixed and unit-tested, NOT measured live

The session limit prevented the before and after runs. Measure these first and
revert what does not help.

| # | Cause, seen in transcripts | Change |
| --- | --- | --- |
| 2 | `refactor-async-await` (glm-5.4) ended after 0 calls with exit 0: "callbacks ... async/await" switched all tools off | Answer without tools only when the working directory has no files |
| 3 | `node -e` was blocked although the system prompt recommends it; the model wrote and removed helper scripts instead | Allow it locally unless it touches environment variables, .env, .ssh or credentials; still blocked over SSH |
| 4 | `--resume` was ignored with `--task` | Restore the session; only messages of the new run count as its result |
| 5 | `feat-rate-limit` (glm-5.4) got no edit tools: "if fewer than ... do not count" was taken for a release workflow with a read-only plan phase. The aborted run exited with 0 | Conditions count only when they are about editing, committing or pushing; a stalled implementation exits with 1 |
| 6 | Same gate as in 5: single words such as "at the start", "dirty", "at most one" or "before changing" also forced the read-only plan phase. 10 ordinary sample requests were all caught | Count only phrases about the workflow itself, such as "worktree is dirty" or "commit and push" |

**Next:** nex-code needs two to three times as many calls as Claude Code with
the fast model. In 21 open runs (four of them unfinished), 46 of 143 reads were readbacks after an edit
(round 1 targets these). Most other reads fetch one small file per call. Also
open: `tests-duration` with glm-5.4 hit the time limit with 6 calls, nearly all
of the output was reasoning.

### Round 6 — Lean loop against the current loop, first pass

Cause: many lost runs came from rules in `cli/agent.js` that steer the model.
`NEX_CORE=lean` runs a plain loop (`cli/core/loop.js`, about 600 lines) with the
same permissions, safety rules, git preflight and SSH limits.

Measured on macOS, one run per cell, 10 open tasks both loops finished:

| solved, mean seconds, mean calls | current loop | lean loop |
| --- | --- | --- |
| glm-5.4 | 8/10, 164 s, 12 | 9/10, 190 s, 23 |
| deepseek-v4.1-flash:1214 | 9/10, 72 s, 13 | 10/10, 33 s, 20 |
| failed but reported success | 3 | 1 |

`long-thirty-modules` distorts the means. There the current loop split the
request into sub-agents, which failed with both models (counted as 0 calls), and
the lean loop solved it with 94 and 98 calls.

The four tasks behind rounds 2, 4 and 5, one run each: before the fixes 2/4 with
glm-5.4 and 4/4 with the fast model (44 s, 20 calls), after them 4/4 and 4/4
(35 s, 13 calls). `node -e` (round 3) was not measured on its own.

Also fixed, unit-tested only: a failed split now falls back to the normal loop,
and server and daemon mode use the status a run returns.

**Not decided yet:** the lean loop becomes the default only after three runs per
task and the holdout tasks. The Ollama session limit stopped the first pass
after 51 runs.

**Next:** the first request is about 27,000 tokens by our own estimate, mostly
fixed rules and 57 tool definitions. Try a shorter prompt and fewer tools in the
lean loop.

### Round 7 — What the benchmark gate caught

The gate blocked the push (91 points instead of 98). Two regressions came from
earlier rounds:

- "Execute the changed code once" made the model install a missing package in 4
  of 6 import-path runs. It now checks the syntax and names the gap instead.
- `node -e` did not count as a check, so nex-code asked for another one. The
  model answered that the evidence already exists, and nex-code replaced 3 of 18
  correct summaries.

Three runs per model on `refactor-fix-broken-import-paths`, mean time and calls:

| | glm-5.4 | deepseek-v4.1-flash:1214 | installs |
| --- | --- | --- | --- |
| baseline `ad28e48` | 30 s, 12 | 15 s, 13 | 0 of 6 |
| before the fix | 45 s, 11 | 24 s, 13 | 4 of 6 |
| after the fix | 21 s, 9 | 12 s, 10 | 0 of 6 |

The gate had the same blind spot and capped runs that had executed the code. It
now accepts inline node runs that load a project file. This rule change raises
our own score, so it was made only after approval.

### Claude Code on the same 10 open tasks (macOS, one run each)

| solved, mean seconds, mean calls | current loop | lean loop | Claude Code |
| --- | --- | --- | --- |
| glm-5.4 | 8/10, 164 s, 12 | 9/10, 190 s, 23 | 10/10, 86 s, 24 |
| deepseek-v4.1-flash:1214 | 9/10, 72 s, 13 | 10/10, 33 s, 20 | 10/10, 32 s, 17 |

Both nex-code columns were measured before the round 7 fixes. The first attempt
to repeat them failed because of a broken link in the measuring setup.

**Decision:** the current loop stays the default, `NEX_CORE=lean` stays optional.
There is only one run per task and no holdout run, and in 7 of 18 gate runs the
lean loop reported success without running the changed code or reading the file
back.

**Next:** repeat both loops three times with the round 7 fixes, including the
holdout tasks, then find out why glm-5.4 needs about twice as long as in Claude
Code.
