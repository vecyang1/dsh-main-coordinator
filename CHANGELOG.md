# Changelog

All notable changes to this project will be documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2026-12-28] - 2026-12-28

### Maintenance
- Auto-sanitize privacy files and local paths (`c3c412b`)

## [0.3.2] - 2026-12-20

### Fixed

- **Thread reports now survive a DSH restart / plugin reload.** Pending dispatches and undelivered reports were in memory only; after a reload the relay forgot them, no `【线程回报】` was sent, and the board could only show 「已中止」. The dispatch ledger (`board.json`, version 2) now persists a `reported` flag and keeps `running` rows. On load `restore()` rebuilds the pending set and `recover()` replays the target thread's session record: an ended turn is settled and reported with a `重启补收` marker, an in-flight turn is re-attached to live `turn/end` tracking, and a dispatch whose message never reached a turn is reported lost after a 10-minute grace period with a re-dispatch hint. A 20-second recovery scan plus an open-turn-less `turn/end` fallback make this idempotent — a dispatch is reported once (`reported` is persisted after delivery).
- **The board no longer marks running rows as 「已中止」 on load.** A row stays `running` across a reload and is resolved by the recovery scan; 「已中止」 is only used when the turn really ended with an abort reason.
- **Delivery is not dropped when the coordinator or `sessionController` is momentarily unavailable** — the outbox retries instead of clearing.

### Tests

- 25 tests pass (19 → 25): board v2 `reported` / `recover` / `reopen` / `markReported`, `findDispatchOutcome`, and four restart simulations (ended turn reported once as 重启补收, in-flight turn re-attached and settled by its real `turn/end`, never-consumed dispatch reported lost while a fresh one is left alone, legacy 「中断」 row resolved from the session record).

## [0.3.1] - 2026-12-20

### Changed

- **Sidebar board: one stacked panel instead of filter chips.** Referencing Claude's coordinator list, the right-sidebar board now shows 进行中 / 已完成 / 空闲 as three collapsible groups stacked in the same scrollable panel (all expanded by default, counts on each header, 20 rows per group + 显示更多). No chips/tabs to click to find a thread; collapse a group only if you want to. The dock strip is unchanged (still collapsed by default).

## [0.3.0] - 2026-12-20

### Added

- **The board now covers every thread, in three groups.** `remote.mainCoordinator.board()` returns a thread catalog alongside the dispatch ledger: `进行中` (an agent turn is running), `已完成` (settled dispatches plus threads whose title starts with `d ` — the user's done mark) and `空闲` (the rest). Rows carry title, workspace, age and a one-line context; clicking a row opens the thread. `remote.mainCoordinator.meta()` exposes just `{ coordinatorId }` for the cheap identity probe.
- **Optional right-sidebar board tab.** The same board is available as a tab in the existing right sidebar (`sidebarRightTabs.register`, id `dsh-main-coordinator`, kind `dsh-main-coordinator-board`), opened from “在侧栏打开” on the strip or the sidebar `+` guide. It has 进行中 / 已完成 / 空闲 chips and pages rows 20 at a time. It never auto-opens, does not modify the existing sidebar panels, and closing the tab restores the previous panel.
- **Density controls.** The dock strip is **collapsed to a single summary line by default**; expanding is height-capped (`max-height: min(40vh, 360px)`, the body scrolls), groups toggle independently (idle is collapsed by default), and each group shows a bounded page (running 10, done 5, idle 3) with a “显示更多（还有 N 条）” button.

### Fixed

- **The board dock no longer hangs or floods the host.** Only the coordinator session polls the board: a cheap `meta` identity probe lets every other session render nothing without touching the thread catalog. Polling is single-flight (`setTimeout` after completion) instead of overlapping `setInterval` requests.
- **Thread catalog is cached and coalesced on the host.** `board()` no longer rebuilds the full catalog on every request: refreshes run in the background with a 15s TTL and 30s failure backoff, and titles come from list-summary projections first (log folding only for a bounded batch of missing titles).
- Removed the temporary `[MC-DEBUG]` dock strip and `/tmp/mc-board-calls.log` instrumentation.

### Tests

- 19 tests pass (16 → 19): board classification, remote caching/coalescing, client registration (dock strip default-collapsed, sidebar tab type + title slot + body slot).

## [0.2.0] - 2026-12-19

### Added

- **线程看板 (dispatch board)**: a coordinator-only strip above the composer (`conversation.input.dock`) showing what the Main Coordinator dispatched — `进行中 N` / `已完成 N`, expandable into rows with task text, thread, workspace, time and outcome; clicking a row opens that thread. Backed by a durable ledger at `~/.dsh/main-coordinator/board.json` (newest ~80 finished rows; rows that were running when the host went away load as interrupted) and a read-only remote `remote.mainCoordinator.board()`. The browser half is `client.js`, declared via `package.json` → `dsh.client`.
- `src/host/board.js` and `src/host/board-remote.js` (host ledger + Typert remote); relay keeps the board in sync on dispatch, settlement, cancellation, expiry and session disposal.

### Removed

- **`mc_wait_threads`** (nine tools → eight). Blocking inside a turn while waiting on one thread stalled every other report and user message; the coordinator now dispatches and ends its turn, and each `【线程回报】` wakes it again. Prompt and tool text updated; README (EN / zh-CN) updated.

### Tests

- 15 tests pass (added `test/board.test.mjs`: ledger lifecycle, relay ↔ board sync, board remote, client registration).

## [0.1.2] - 2026-12-19

### Fixed

- **No second thread can be created in the coordinator's space.** The coordinator's home (`~/.dsh/main-coordinator/workspace`) is no longer registered as a DSH workspace. Previously the sidebar showed “+” on that workspace, so a thread created there became an ordinary, non-coordinator thread sitting inside 主协调台. The coordinator thread is now created with `cwd` only (`sessionController.create({ cwd, sessionId })`) and stays the single pinned lead thread under “未分组”.
- **Upgrade cleanup**: an existing legacy `主协调台` workspace registration is removed on load via `workspaceRegistry.delete` (its directory and every session log are kept; its threads move to “未分组”). `state.workspaceId` is kept only for compatibility and is now always `undefined`.
- **`mc_spawn_thread` never targets the coordinator directory.** With `workspace` omitted it picks the most recently updated real workspace (and says which one); an explicit reference to the coordinator directory or a “主协调台” workspace is refused with a clear error. Coordinator prompt updated accordingly (it has no workspace of its own).

### Tests

- 9 tests pass: added coverage for legacy workspace removal, cwd-only coordinator creation, default workspace selection, and the coordinator-workspace refusal.

## [0.1.1] - 2026-12-19

### Fixed

- The coordinator is now strictly a dispatcher: it dispatches, reads threads and reports, and summarizes — it no longer does the work itself. The coordinator prompt forbids running commands, editing files, searching the web or investigating on its own; even diagnosis and investigation must be delegated to a worker thread.
- Coordinator tool gate: execution tools are hidden through `agent.ctx.tools.restrict({ allow: mc_* })`; the per-agent CUA program entry `cua_run_code`, which lives in the agent's own tool layer and is exempt from `restrict`, is removed from the coordinator, and a name-whitelist `agent.ctx.tools.guard` refuses every call outside the nine `mc_*` tools.
- The persisted coordinator id is loaded before any agent is created, and the running coordinator is resolved (`controller.resolveAgent`) on bootstrap and reload, so an already-live coordinator is re-restricted instead of staying wide open.

### Changed

- `mc_send_message` self-dispatch hint clarified; prompt boundary rewritten; tests cover the hard guard and re-restriction on reload.

## [0.1.0] - 2026-12-19

First public release.

### Added

- `主协调台` workspace and a single pinned `主协调 · Main Coordinator` lead
  thread, created and restored through the host's own `workspaceRegistry` /
  `sessionController`.
- Nine `mc_*` coordination tools, visible only to the coordinator thread:
  `mc_layout`, `mc_list_workspaces`, `mc_list_threads`, `mc_search_threads`,
  `mc_thread_status`, `mc_read_thread`, `mc_send_message`, `mc_spawn_thread`,
  `mc_wait_threads`.
- Turn-accurate thread reports (relay): a report is produced only when a tracked
  dispatched message is actually consumed by a target thread turn; concurrent
  reports are merged; failures are retried with backoff.
- Coordinator-only system prompt covering identity, tool map, working method
  and boundaries.
- Tool gate: `mc_*` tools are denied on every non-coordinator agent through
  `agent.ctx.tools.restrict`, with a per-name fallback.
- State file at `~/.dsh/main-coordinator/state.json` for recovery, and
  self-healing when the coordinator thread is archived or missing.
- Tests (`node --test`) and bilingual documentation (English, 简体中文).
