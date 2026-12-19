# Changelog

All notable changes to this project will be documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
