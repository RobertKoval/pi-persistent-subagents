# Tool reference

All IDs refer to workers owned by the current parent session. `/pworkers` provides a human-readable view of the same pool; in the TUI it opens one worker's conversation, and what the user types there reaches the worker through `send_input` `auto`, prefixed with a line saying the user wrote it, not the parent.

| Tool | Required | Optional |
| --- | --- | --- |
| `spawn_agent` | `task` | `name`, `role`, `provider`, `model`, `thinking`, `cwd`, `reuse`, `cache_retention`, `context_budget_tokens`, `time_budget_ms` |
| `send_input` | `id`, `message` | `mode`: `auto`, `steer`, `follow_up`, `interrupt`; `time_budget_ms` |
| `wait_agent` | `ids` | `until`: `any` or `all`; `timeout_ms` (default 30000); `verbose` |
| `list_agents` | — | `verbose` |
| `read_agent_trace` | `id` | `before`, `after` or `step` (one of them); `errors_only`; `max_chars` (1000–16000, default 4000) |
| `close_agent` | `id` | — |
| `resume_agent` | `id` | — |

## Sending work

`spawn_agent` returns after the child's `get_state` handshake and initial prompt acceptance. It does not wait for the task to finish. `reuse`, `cache_retention` and `context_budget_tokens` are described in [configuration](configuration.md#context-budget).

| Mode | Idle worker | Running worker |
| --- | --- | --- |
| `auto` / `steer` | Prompt | Steer |
| `follow_up` | Prompt | Queue follow-up |
| `interrupt` | Prompt | Abort, then prompt |

Each input is one Pi `prompt` command with `streamingBehavior`, so Pi decides atomically whether to start a run or queue into the current one; there is no state check that a finishing run could invalidate. The acknowledgement reports Pi's `disposition`: `started`, `queued` (into the running turn; it settles once, after the queued work) or `handled` (an extension command consumed it, no run started, the worker stays idle). The worker is marked running before anything is awaited, so a `wait_agent` issued in parallel waits for this input instead of returning the previous result. An interrupted run is superseded: it never appears as a result.

State-changing input is serialized per worker. Use `wait_agent` to wait for the result. `agent_settled` marks the end of the current run, not the end of the process.

## Time budget

`time_budget_ms` (1 s to 1 day) limits the wall-clock time of the run that `spawn_agent` or `send_input` starts or joins. When it runs out, the run is aborted and the worker is asked, in the same session, to stop calling tools and report only what it confirmed: findings with their evidence, what did not work, what is open. That reply is the run's result, with outcome `concluded`. The worker keeps everything it read, so the work is not lost as it would be with `interrupt` or `close_agent`. If the reply takes longer than `concludeTimeoutMs` (default 2 min), the run is aborted with outcome `aborted` and an error saying so. An `interrupt` from the parent cancels a conclude in progress. `send_input` without `time_budget_ms` leaves a running worker's budget as it is; with it, the budget restarts. The pattern is Cairn's two-phase explore/conclude.

## Results and lifecycle

Model-visible tool results use [TOON](https://github.com/toon-format/toon). Pi RPC itself remains JSONL, and structured tool `details` remain unchanged for integrations.

- `send_input` acknowledges with `id`, `status`, `pid`, `disposition`, `budget_compaction` when the [context budget](configuration.md#context-budget) compacted the worker first, and an error if present. It does not repeat output, paths or usage.
- `spawn_agent` also reports the selected provider/model; `resume_agent` adds cache continuity.
- `list_agents` returns a compact table of ID, name/role, state, PID, model and error, `stale` for a worker whose [agent file](configuration.md#agent-files) changed since it started, the `roles` (name, description, model, source: `config`, `global`, `project`, `env`, or a file source with `+config`), and `warnings` about agent files it could not use. It does not fetch worker output. `verbose` adds `agent_file` (path, revision, stale, missing) for workers started from one.
- `wait_agent` returns timeout state and each selected worker's ID, state, `outcome`, result_id, error and full latest output.
- `verbose: true` on list/wait adds the full metadata, session path, usage, reuse/cache policy and latest output; on `list_agents` it also adds live `context` usage against the budget.

`idle` means the run has settled. `outcome` says how: `completed`, `concluded` (the run used up its [time budget](#time-budget) and the result is the worker's report of what it confirmed), `error` (the final assistant message failed after Pi's retries; `error` holds the provider message, such as a 429) or `aborted` (an abort the parent did not request through `interrupt`). An attempt that failed and was then retried successfully reports `completed`. Check the output before treating `completed` as correct. Multiline output and special characters are encoded by the TOON library without truncation.

`wait_agent` returns when the requested workers are idle, closed or crashed. Its timeout does not kill them. A crashed worker needs `resume_agent` before more input; a saved session must exist.

`close_agent` stops the process but keeps metadata. `resume_agent` returns a different PID on the same saved session and reports `cold_process`. Related turns in a live process report `warm_process`; neither label is proof of a provider cache hit.

Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Availability depends on the model.

Completion notifications are short wake-up signals without worker output, of the form `Worker <id>: <outcome> (result <result_id>).`. They wait in the extension while the manager is busy and start a turn only for unread, unannounced results once it is idle. Set notifyOnSettled:false to disable automatic continuation. Use `wait_agent` with the notified ID to fetch the result on demand.

## Reading a worker's trace

`read_agent_trace` shows how a worker got to its result, or where it failed, without its transcript. It reads the worker's session file, follows the active branch (the parent chain of the last entry, as Pi does on load) and returns one TOON page:

```text
worker: {id, status, outcome, error}
total: 412
shown: 19
older: e5959ddd
newer: null
steps[19]{id,kind,text}:
  e5959ddd,ok,"read: TODO.md ⇒ # TODO …"
```

Each row is one step. `kind` is `in` (input from the parent, or `(from the user)`), `say` (what the worker wrote), `ok`, `err`, `run` or `cut` (a tool call with a successful result, a failed one, none yet, or none ever: its message was cut off while streaming, the worker went on to a new message without it, or the worker is no longer working) and `note` (compaction, branch summary, provider error, abort). A call shows the tool, its main argument and the result: arguments to 160 characters, results to 160, failed results to 400, inputs (with the user marker) to 300, other text to 400. A cut never leaves half of a surrogate pair, which providers reject as invalid Unicode; it can still split a combined emoji or an accent from its letter. Thinking is never included. Tool results come from whatever the worker touched; treat them as data.

The page never exceeds `max_chars`. Without a cursor it holds the newest steps that fit. `before=<older>` gives the steps before the page, `after=<newer>` the steps after it; `older`/`newer` are null at either end. To follow a working worker, pass the `follow` value of the newest page as `after`. `follow` appears on a page that reaches the newest step. It stops before the first call still running, so that call comes again with its result; with nothing running it is the newest step. `errors_only` keeps failed calls and error or abort notes. `step=<id>` returns that one step with its full arguments and result, cut only to `max_chars`. Reading a trace does not mark a result as read.

Ids never change as the worker goes on, so an id from a page of a running worker stays a valid cursor. A step takes its entry's id; within an assistant message, tool calls are `<id>.0`, `<id>.1`, …, a later run of text `<id>.t1`, … and the error or abort note `<id>.e`, in the order of the message. The session file is read line by line, so a large one does not need to fit in one string, and thinking and image data are dropped as it is read.

## Result identity and delivery

Each completed run has a `result_id`. Repeated transport settlement does not create a new completion, but two distinct runs with identical output have different IDs. Starting new work clears the current result ID; it does not mutate unread completed snapshots.

`wait_agent` returns the current state/result and, when needed, `additional_results` containing older unread completion snapshots. These are historical results, not additional live workers. Only returned results are marked read. `list_agents(verbose:true)` marks its displayed current completed result as read; compact listing does not consume results.

Read means delivered to the manager, not accepted as correct. The extension does not choose retries, reviewers or models. Repeating an explicit wait remains possible; automatic notifications are not repeated for a result that was already returned.

The unread inbox is scoped to the live parent extension instance. The latest result ID is persisted for close/resume; all worker transcripts remain in Pi sessions. Reload still terminates workers and clears the in-memory inbox, so retrieve pending results before reloading when you need the historical copies through this API.
