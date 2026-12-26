# dsh-main-coordinator · Main Coordinator

A pinned lead-agent window for [DeepSeek Harness](https://github.com/deepseek-ai): one thread you talk to, which can see every thread in every workspace, read their context, split and dispatch work, receive a report when each target turn ends, and summarize or follow up.

中文文档：[README.zh-CN.md](README.zh-CN.md)

## What you get

- One pinned thread **《主协调 · Main Coordinator》** at the top of the sidebar (it belongs to no workspace and sits pinned under “未分组”). Its working directory is `~/.dsh/main-coordinator/workspace`, but that directory is **never registered as a DSH workspace** — so the coordinator stays unique: the sidebar offers no “new thread” button beside it, and no second thread can slip into the coordinator's own space. Pinning and the title go through the host's own `workspaceRegistry` / `sessionController`, like a thread pinned by hand.
- A set of eight `mc_*` coordination tools that only the coordinator thread can see. **The coordinator is a dispatcher, never a worker**: it cannot run commands, read or edit files, search the web or drive the desktop — those execution tools are hidden from its view (`agent.ctx.tools.restrict({ allow })`) and any remaining one is refused by a hard guard (`agent.ctx.tools.guard`). Every other agent gets the eight `mc_*` tools denied, so ordinary threads can neither see them nor call them.
- A coordinator-only system prompt (identity, tool map, working method, boundaries) injected only into that thread.
- **Thread reports**: when a thread you dispatched to finishes its turn, the coordinator receives a compact `【线程回报】` message (outcome, summary, thread id, workspace) and wakes up to fold it into the plan. Reports are tied to the exact dispatched message, so an unrelated turn started by a human in that thread does not produce a false report.
- **Dispatch board (`线程看板`)**: a one-line summary strip above the coordinator's composer (only in the coordinator thread, collapsed by default): `进行中 N` / `已完成 N` / `空闲 N`. Expanding it lists threads by group (task line, workspace, time, outcome); clicking a row opens that thread. The expanded body is height-capped and scrolls, showing a bounded page per group (running 10, done 5, idle 3 — idle collapsed by default) with a “Show more” control. Done covers settled dispatches and threads whose title starts with `d `; idle is everything else that is not running. An optional right-sidebar `线程看板` tab is available too (registered through the official `sidebarRightTabs`; open it from “Open in sidebar” on the strip or the sidebar + guide): all three groups (进行中 / 已完成 / 空闲) stack in one scrollable panel — no filter tabs to click; each group header shows its count and collapses on click (all expanded by default, 20 rows each plus Show more). It never opens by itself and leaves the existing sidebar panels alone — closing the tab brings back the previous 环境/上下文 panel. The coordinator dispatches and ends its turn; there is no blocking wait tool.
- **Self-healing state**: if the coordinator thread is archived or missing, the plugin creates a fresh one, names it `主协调 · Main Coordinator`, pins it and keeps going.

## Requirements

- DeepSeek Harness **0.3.0-rc.3** or a later compatible `0.3.x` (`engines.dsh: ^0.3.0-rc.3`, the version the plugin was built and tested against).
- A profile that provides the standard host services `workspaceRegistry` and `sessionController`; `sessionQuery` is optional but recommended (it supplies thread titles and full-text search). The standard **Desktop** and **Web** profiles include them.
- No runtime dependencies, no build step. Pure ESM JavaScript running inside the DSH host process.

## Install

Once the entry is live in [dsh-market](https://github.com/dsh-market/dsh-market), install it from **Plugins → Plugin Market** with one click.

Manual install through the DSH CLI (replace `desktop` with your profile name):

```sh
# pinned release tarball (recommended)
dsh plugin --profile desktop add https://github.com/vecyang1/dsh-main-coordinator/releases/download/v0.1.0/dsh-main-coordinator-0.1.0.tgz

# or track the source on main (no build step needed)
dsh plugin --profile desktop add github:vecyang1/dsh-main-coordinator
```

Then reload or restart the profile. On first load the plugin creates the pinned coordinator thread, `~/.dsh/main-coordinator/state.json`, and its private working directory `~/.dsh/main-coordinator/workspace` (only used as a cwd, not as a workspace).

To disable it: turn off the **Main Coordinator** row in **Plugins**, or remove `dsh-main-coordinator` from your profile. Disabling removes the tools, the prompt and the relay; the coordinator thread and its history stay where they are.

**Upgrading (≤0.1.1 → 0.1.2)**: the legacy `主协调台` workspace registration is removed automatically (its directory and all session logs are kept); the coordinator moves to “未分组” and stays pinned. Any other thread that used to live in `主协调台` moves there as well; it remains an ordinary thread (not a coordinator) and can be moved or archived from the sidebar.

## Usage

Open **《主协调 · Main Coordinator》** and talk to it as your planning desk. For example:

- "List every thread currently running something related to a 1Password task and summarize them for me."
- "Split the verification work for project X in two: send part A to that thread, part B to this one, and tell me when both are done."
- "Create a new thread in workspace `2026-12-17 dsh` to do the following: …"
- "That report looks wrong — re-read the thread and tell the worker exactly what to fix."

The coordinator will usually start with `mc_layout` to see the whole board, then `mc_list_threads` / `mc_search_threads` to locate targets, `mc_read_thread` to read context, `mc_send_message` or `mc_spawn_thread` to dispatch, and then **end its turn immediately**. Each worker's report arrives as a new message that wakes the coordinator again. There is deliberately no blocking wait tool: holding a turn while waiting on one thread would stall every other report and user message.

**Done threads**: a thread whose title starts with `d ` (lowercase `d` + space, e.g. `d Switch Gemini Ultra account in OpenCode`) is marked by the user as done. The coordinator prompt tells it to ignore such threads in inventories, leftover lists and pending work — they are history only, until the user brings them up again.

## Tools

Only the coordinator thread can see these. Tool descriptions and the coordinator prompt are currently written in Chinese.

| Tool | What it does |
| --- | --- |
| `mc_layout` | Console overview: the coordinator's own identity, all workspaces with thread counts, and the threads that are running right now. Read-only; never wakes a thread. |
| `mc_list_workspaces` | Lists every workspace: title, path, id, thread counts, pinned/archived summary. |
| `mc_list_threads` | Lists threads (all workspaces or one): title, session id, running/idle, updated time; supports `limit` / `offset`. |
| `mc_search_threads` | Finds threads across workspaces: first the host's full-text index (`sessionQuery.searchSessions`); when that index is unavailable it falls back to scanning the content of the most recently updated threads (`sessionQuery.filterEvents`, bounded by count and time), and finally to title matching. |
| `mc_thread_status` | Status digest for one or several threads: running/idle, last turn outcome, last user/assistant message, and whether a dispatched report is pending. |
| `mc_read_thread` | Reads the last N turns of a thread (user/assistant text plus the number of tool calls per turn), for checking background, progress and deliverable quality. |
| `mc_send_message` | Sends a task, follow-up or correction to any thread. Target by `session_id` or by `title` (plus optional `workspace`). Mode `steer` (default) wakes an idle thread immediately and joins a busy thread's current turn; `followup` queues for its next turn. |
| `mc_spawn_thread` | Creates a new thread in a chosen workspace (when omitted, the most recently updated real workspace is used; the coordinator directory and “主协调台” are always refused) and immediately dispatches its first task; optional `title`. |
All arguments are validated against the host's supported JSON Schema subset (`type`, `properties`, `required`, `additionalProperties`, `enum`, `items`, `description`).

**Dispatch boundary**: the coordinator thread has exactly these eight tools. `agent.ctx.tools.restrict({ allow: TOOL_NAMES })` removes bash, file, web, subagent and other execution tools from its view. DSH's CUA provider includes a `cua_run_code` program entry in each agent's own tool layer (and `tools.restrict` by design never masks a scope's own inclusions), so the plugin drops that inclusion on the coordinator and adds a name-whitelist `agent.ctx.tools.guard` that refuses every call outside `mc_*` with a hint to dispatch it to a worker thread. Investigation, debugging, fixes, report files and tests are always handed off through `mc_spawn_thread` / `mc_send_message`; the coordinator only reads threads and reports (`mc_read_thread` / `mc_search_threads` / `mc_thread_status`) and folds them into an answer.

## How reports work

1. Before delivering a message, `mc_send_message` / `mc_spawn_thread` registers the message id with the relay for the target session (`relay.track(sessionId, { messageId })`).
2. The relay subscribes to `session/event`. A pending report is settled only when that message id is claimed by a turn of the target thread (`agent/inbox/claimed`), and the turn actually ends (`turn/end`). A human's unrelated turn in the same thread never settles someone else's dispatch.
3. On settlement the relay builds a report of at most ~1200 characters: thread title and id, workspace, outcome (completed / failed / aborted / …), a summary (the last non-empty assistant text of the turn, falling back to the task text), and suggested next actions.
4. Reports that finish close together are merged into one message; delivery failures are retried with backoff.
5. Delivery uses `sessionController.resolveAgent(coordinatorId).followup(createUserMessage(...))`: if the coordinator is busy the report queues for its next turn; if it is idle the report wakes it. Turns of the coordinator itself are skipped, and dispatches cannot report to themselves.
6. **Restart recovery.** `board.json` keeps a `reported` flag per dispatch and keeps `running` rows across reloads. On load (and every 20 seconds) the relay replays the target thread's session record via `sessionQuery.readSession`: a turn that ended while the plugin was away is settled with its real outcome and reported with a `重启补收` (recovered) marker; a turn still in flight is re-attached to live `turn/end` tracking; a dispatched message that never reached a turn is reported as lost with a hint to re-dispatch. A dispatch is reported at most once (`reported` is persisted after delivery).

Each dispatch is also written to the board ledger with `status: "running"` and settled (`done` / `failed` + summary) at the same moment the report is built; the coordinator's client strip polls a read-only remote (`remote.mainCoordinator.board()`) while it is visible. Without the UI (non-web profile) the tools still work; the ledger is just an optional read model.

## State and self-healing

- `~/.dsh/main-coordinator/state.json` holds `{ version, coordinatorId, workspaceId, updatedAt }`; `workspaceId` is kept only for compatibility and is now always `undefined`.
- `~/.dsh/main-coordinator/board.json` holds the dispatch board (`{ version: 2, tasks }`; `reported` tracks whether the report was delivered, and `running` / unreported rows are never pruned).
- On load the plugin first removes the legacy `主协调台` workspace registration (`workspaceRegistry.delete`; directory and logs are kept), then reuses the persisted coordinator thread. If it was archived or no longer exists, the plugin creates a new coordinator thread (with `cwd` = `~/.dsh/main-coordinator/workspace` and **no** `workspaceId`), renames it `主协调 · Main Coordinator` and pins it.
- When creating the coordinator the plugin writes `coordinatorId` into runtime state *before* calling `sessionController.create({ cwd: workspaceDir, sessionId })`, so the tool gate on `agent/created` recognises the new thread as the coordinator. (An agent whose tools were restricted cannot be un-restricted later; the restriction lives as long as the agent.)
- Pending dispatches and the delivery outbox are rebuilt from the ledger after a restart: `restore()` reloads pending records from `board.json` and `recover()` settles / re-attaches / reports-lost from the session record. The board label 「已中止」 is now only used when the turn really ended with an abort reason, not for an unknown outcome caused by a reload.

## Project layout

| File | Role |
| --- | --- |
| `index.js` | Plugin entry (`name`, `inject: ['tools', 'systemPrompt']`, `apply`). Waits for `workspaceRegistry` / `sessionController`, loads or creates coordinator state, injects the system prompt for the coordinator only, registers the tools, gates them on non-coordinator agents, wires the board, the relay and the board remote, and re-checks on `agent/disposed`. |
| `src/host/tools.js` | The eight `mc_*` tools; catalog building merges workspace membership from `workspaceRegistry`, thread summaries from `sessionController.list()`, and titles from `sessionQuery.readTitleSnapshots()`. |
| `src/host/board.js` | Durable dispatch ledger (`board.json`): open / settle / cancel / failSession / expire / list. |
| `src/host/board-remote.js` | Read-only `board()` remote (`remote.mainCoordinator`) consumed by the client strip. |
| `src/host/relay.js` | Track, settle, merge and deliver thread reports; keeps the board in sync. |
| `client.js` | Browser half: the coordinator-only `线程看板` strip on `conversation.input.dock` (collapsed by default) plus the optional right-sidebar `线程看板` tab. |
| `src/host/transcript.js` | Reads `sessionQuery.readSession` events and folds them into turns (user/assistant text, tool-call counts, outcome mapping, rendering, size limits). |
| `src/host/message.js` | User-message construction, text extraction, time/truncation helpers. |
| `src/host/prompt.js` | Coordinator-only system prompt. |
| `test/core.test.mjs`, `test/tools.test.mjs`, `test/board.test.mjs` | `node --test test/*.test.mjs` — transcript folding, relay settlement, tool contract, prompt coverage, board ledger and client registration. |

## Permissions and privacy

- Reads local session titles and transcripts **only** through the host's own services (`workspaceRegistry`, `sessionController`, `sessionQuery`); it never reads session files directly.
- Writes only `~/.dsh/main-coordinator/state.json` and its private working directory; pins and the workspace list are persisted by the host's own `workspace.json`.
- Sends messages only to threads of the same DSH profile, through `sessionController.resolveAgent(...).followup(...)`.
- Makes no network requests and stores no telemetry.

## Limitations

- **Chinese-first UI text**: tool descriptions, tool output and the coordinator prompt are in Chinese; the coordinator replies in the language you write in.
- **Search depends on the index**: with the session-query index disabled (for example `openAt: "never"`), `mc_search_threads` scans the most recently updated 24 threads (40 when a workspace is specified) within a ~9 second budget; older threads are only reachable by title match.
- **Text only**: `mc_read_thread` returns user/assistant text and tool-call counts — not tool arguments/results, images or attachments.
- **Guard relies on host APIs**: `agent.ctx.tools.restrict` and `agent.ctx.tools.guard` are public host APIs; dropping the CUA provider's `cua_run_code` inclusion from the agent's own tool layer relies on the current DSH tools-layer internals. If a future DSH change makes that cleanup unavailable, the hard guard still refuses every non-`mc_*` call (the tool may reappear in the list but stays uncallable).
- **One coordinator per profile**, stored under `~/.dsh/main-coordinator`.
- **UI surface**: the main entry of `线程看板` is the dock strip above the composer (collapsed by default); the optional right-sidebar tab registers through the official `sidebarRightTabs` and only occupies the sidebar while open (closing it restores the previous panel). If a sidebar plugin hides or reorders pinned threads, the coordinator may only be visible under “未分组”.

## Development

```sh
npm test          # node --test test/*.test.mjs (Node 20+)
node --check index.js
```

There is nothing to build and no runtime dependency. Changes take effect after reloading the plugin in DSH (or restarting the profile).

## Agentic Usage and Distributed Contribution

> Agent接入后可自行推理, 也可以完善和提交回改进。

AI coding agents can autonomously reason over this repository and are welcomed to submit improvements back upstream.

- **Autonomous Reasoning**: Agents can inspect CLI flags, JSON schemas, and test contracts to reason and execute workflows without manual intervention.
- **Distributed Contribution**: When your agent fixes an edge case, adds an adapter, or improves a workflow in real-world usage, ask your agent to run the test suite and submit a Pull Request via `gh pr create`.

## License

[MIT](LICENSE)
