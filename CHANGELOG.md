# Changelog

## 0.9.0 — unreleased

### Added

- Agent files: a role can be a Markdown file in `~/.pi/agent/agents`, a trusted project's `.pi/agents`, or a folder named in `PI_PERSISTENT_SUBAGENTS_AGENTS_DIR`, in the format of Pi's subagent example. The body joins the worker's system prompt; `tools` is its tool allowlist; `skills` are the only skills it loads, confined to the folder that holds the `agents` folder. Files are read at each spawn, list and resume, so an agent written during a session can be spawned without reloading Pi. Each worker records the file and revision it started from: `list_agents` marks it `stale` when the file changes, and `resume_agent` restarts it with the current file. Agent files cannot set `extensions`. [Agent files](docs/configuration.md#agent-files)
- `list_agents` reports where each role comes from (`source`) and warnings about agent files it could not use.

### Changed

- Requires Pi 1.10 or later in 1.x (was 1.6), the current release this plugin is developed and tested against.

## 0.8.1 — 2026-12-14

### Fixed

- "metrics recording failed; this session has a telemetry gap" under many workers. `bindTask` rewrites a finished task's id in one write transaction, and two of its statements scanned every span of the database (2.7 s at 240 thousand spans, the size of a few weeks of use). Workers recording at the same time waited behind that lock, and past the 5 s busy timeout their write failed and turned metrics off for the session. Both columns are now indexed (`metric_task`, `metric_parent_task`, created on first open of an existing database in about 2 s): the same rebinding takes 1 ms.

### Changed

- The warning says why recording failed (the error's message), so a cause other than the database lock can be told apart.

## 0.8.0 — 2026-12-14

### Added

- The `persistent-subagents:state` event carries `maxAgents`, the number of workers that may be alive at once. A listener (pisec's hunt mode tells its operator how many slots it has) no longer has to read the setting itself. Idle workers hold a slot too, so a listener can tell the parent to `close_agent` the ones it no longer needs.

### Changed

- Developed and tested against Pi 1.10.0 (was 1.8.0). Typecheck, the 248 unit tests and the 8 end-to-end tests against the installed Pi with a mock model pass unchanged. The supported range is unchanged: Pi 1.6 or later in 1.x.

## 0.7.0 — 2026-12-09

### Added

- `read_agent_trace`: what a worker did, step by step, for its parent: inputs, what it wrote, each tool call with a clipped result, errors, aborts and compactions, never its thinking. One TOON page never exceeds `max_chars` (default 4000, 1000–16000), so reading a long or failed worker cannot flood the parent's context. Pages go back with `before`, forward with `after`; `errors_only` keeps the failures; `step` expands one step in full. Step ids stay the same while the worker goes on; a page that reaches the newest step carries `follow`, the cursor to pass as `after` to follow a working worker without missing the result of a call that was still running. On an 87 MB session (12 thousand steps) a page takes about a second.

## 0.6.0 — 2026-12-07

### Added

- Talking to a worker directly. In the TUI, `/pworkers` opens a picker (or `/pworkers <id|name>` opens one worker) with the worker's conversation: its task, answers, tool calls with their command or path, the first lines of tool output, and what it is streaming or running now. A line typed there goes to that worker as `send_input` `auto`: a running worker reads it at its next step, an idle one starts a new run. The line reaches the worker marked as the user's, so it can tell it from its parent's input; the parent agent sees the outcome in `wait_agent` as for any other run. A worker without a process is shown read-only. Outside the TUI `/pworkers` still prints the list.
- The `persistent-subagents:state` event also carries each worker's `outcome`, `completionId` and `error` (cut to 500 characters), so another extension can tell when a run ended and how without parsing `wait_agent` output.
- `WorkerPool.onEvent`: every RPC event of every live worker, for views that follow a worker.
- A message you send while the agent is in `wait_agent` (Enter, i.e. Pi's steering) ends the wait at once instead of after the workers finish or the timeout. The result carries `interrupted: user_message` and the workers' current state; the workers keep running, and Pi hands your message to the agent before its next model call, so Escape is no longer needed to get through. A follow-up message (Alt+Enter) still waits.
- `time_budget_ms` on `spawn_agent` and `send_input`. When a run uses up its budget it is aborted, and the worker is asked in the same session to report only what it confirmed; that reply is the result, with the new outcome `concluded`, instead of the work being lost. `concludeTimeoutMs` (default 120000) bounds that reply; past it the run is aborted with an error. Taken from Cairn's two-phase explore/conclude.

### Fixed

- `WorkerPool.waitForAgents` ignored an abort signal that was already aborted when the wait started and waited for the workers or the timeout.

### Changed

- Developed and tested against Pi 1.8.0 (was 1.6.0). Its dependency tree no longer carries the minimatch 11.0.3 flagged by Dependabot (quadratic compile time for long wildcard patterns; development-only here). The supported range is unchanged: Pi 1.6 or later in 1.x.

## 0.5.0 — 2026-12-04

### Added

- Worker state on Pi's shared extension event bus: after every status change, and once when the pool starts, the extension emits `persistent-subagents:state` on `pi.events` with `{ parentSessionId, agents: [{ id, name, status, model }] }`, a full snapshot. Another extension can keep a floor on parallel work or show who is busy without parsing tool output.

## 0.4.1 — 2026-11-21

### Fixed

- `.pi/persistent-subagents.json` was read even when Pi had declined to trust the project (`--no-approve` or a saved "no"), so the folder could set roles, limits and other worker settings. It is now ignored with a warning, as Pi ignores its own project settings.

## 0.4.0 — 2026-11-21

Requires **Pi 1.6** or later in the 1.x line (tested with 1.6.0). Pi 0.85 is no longer supported.

### Fixed

- Spawning without a model failed on Pi 1.x, which refuses `--provider` without `--model`. An inherited provider is now paired with Pi's configured default model, or the parent's model.
- `interrupt` reported the aborted run as a finished result before the replacement ran. It is now superseded silently.
- `send_input` read the worker state and then chose prompt or steer, which could race a finishing run. It now sends one atomic Pi prompt and reports Pi's `disposition`.
- A `wait_agent` issued in parallel with `send_input` could return the previous result.
- A task or input consumed by an extension command left the worker `running` forever.
- An error from an attempt that Pi then retried successfully stuck to the result.
- Shutdown sent SIGKILL after 1.5 s, which could cut off Pi's OAuth refresh and revoke the shared sign-in. Workers now get stdin EOF and SIGTERM, with a 10 s grace.

### Added

- Footer status with the session's total cost: main + all workers, including closed, resumed and nested ones, from Pi's own session ledgers.
- `outcome` on results and notifications: `completed`, `error` or `aborted`.
- Context budget (`contextBudgetTokens`, `context_budget_tokens`): an idle worker above it is compacted before new input. `list_agents(verbose)` shows context usage.
- `reuse` hint; `one_shot` stops Pi's idle cache warming in that worker. `cacheRetention: long` per worker.
- Role `description`; `list_agents` lists roles, and an unknown role names the configured ones.
- `workerExtensions` and role `extensions` (global config only) to load extensions into workers.
- Worker identity environment: `PI_PERSISTENT_SUBAGENT_ID`, `_NAME`, `_ROLE`, `_REUSE` next to `_DEPTH`.
- An installed-Pi test suite against a local mock model, run in CI.

### Changed

- `shutdownGraceMs` defaults to 10000.
- Completion notifications name the outcome instead of `idle`.
