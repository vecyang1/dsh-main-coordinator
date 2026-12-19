# Changelog

All notable changes to this project will be documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
