# dsh-main-coordinator · 主协调台

给 [DeepSeek Harness](https://github.com/deepseek-ai) 一个**置顶的 Lead Agent 窗口**：《主协调 · Main Coordinator》。你只需要在这一个线程里说需求和拍板；它能看到本机所有工作区的线程，读上下文、拆任务、派给最合适的线程（或新建线程）、在目标回合结束时自动收到回报、汇总结果并继续跟进。

English: [README.md](README.md)

## 它带来什么

- 一条置顶线程 **《主协调 · Main Coordinator》**，固定在侧边栏最上方（它不属于任何工作区，列在“未分组”里并被置顶）。它的工作目录是 `~/.dsh/main-coordinator/workspace`，但**不会**注册成 DSH 工作区——所以主协调永远是唯一的：侧边栏不会在它旁边出现“新建线程”按钮，没有第二条线程能混进主协调台。置顶与标题走宿主自己的 `workspaceRegistry` / `sessionController`，与手动置顶的线程一致。
- 一组 8 个 `mc_*` 调度工具，只对主协调线程可见。**主协调是纯调度员**：它不能执行命令、读写文件、联网或操作桌面——这些执行类工具对它要么被隐藏（`agent.ctx.tools.restrict({ allow })`），要么被硬守卫拦下（`agent.ctx.tools.guard`）；其他 agent 则被 deny 掉这 8 个 `mc_*` 工具，普通线程既看不到、也调不到。
- 只注入主协调线程的系统提示（身份、工具表、工作方式、边界）。
- **线程回报**：派发出去的目标线程跑完一个回合后，主协调会收到一条紧凑的 `【线程回报】`（结局、摘要、线程 id、工作区）并醒来处理。回报绑定到具体的派发消息 id——人类在该线程里发起的无关回合不会触发误报。
- **线程看板**：主协调输入框上方的一条摘要条（只在协调线程里出现，默认折叠成一行）：`进行中 N` / `已完成 N` / `空闲 N`。展开后按组列出线程（任务说明、工作区、时间、结局），点击某行打开该线程；展开内容限高滚动，默认每组只显示前几条（进行中 10 / 已完成 5 / 空闲 3），空闲组默认收起，每组都有「显示更多」。`已完成` 包含已结算的派发与实际结束且标题以 `d ` 开头的线程，`空闲` 是其余没有在跑的线程。另有可选的右侧栏「线程看板」标签页（通过官方 `sidebarRightTabs` 注册；点摘要条上的「在侧栏打开」或侧栏 `+` 引导页打开），三组（进行中 / 已完成 / 空闲）在同一块可滚动面板里自上而下排列，组标题带计数、可点击折叠/展开（默认全部展开，每组先显示 20 条 +「显示更多」）；它不会自动打开，也不改动现有侧栏面板——关闭该标签页即恢复原来的「环境/上下文」面板。主协调派发完就结束回合，没有阻塞等待工具。
- **自愈状态**：协调线程被归档或不存在时，插件会新建一个，改名 `主协调 · Main Coordinator` 并置顶，然后继续工作。

## 环境要求

- DeepSeek Harness **0.3.0-rc.3** 或兼容的后续 `0.3.x`（`engines.dsh: ^0.3.0-rc.3`，本插件在该版本上构建并实测）。
- 使用标准 **Desktop** 或 **Web** profile：宿主需要提供 `workspaceRegistry`、`sessionController` 服务；`sessionQuery` 可选（提供线程标题与全文搜索）。
- 无运行时依赖、无构建步骤，纯 ESM JavaScript，在 DSH 宿主进程内运行。

## 安装

在 [dsh-market](https://github.com/dsh-market/dsh-market) 收录后，可在 **Plugins → Plugin Market** 一键安装。

用 DSH CLI 手动安装（把 `desktop` 换成你的 profile 名）：

```sh
# 固定版本的 release tarball（推荐）
dsh plugin --profile desktop add https://github.com/vecyang1/dsh-main-coordinator/releases/download/v0.1.0/dsh-main-coordinator-0.1.0.tgz

# 或跟踪 main 分支源码（无需构建）
dsh plugin --profile desktop add github:vecyang1/dsh-main-coordinator
```

然后重载或重启 profile。首次加载会创建置顶的主协调线程、`~/.dsh/main-coordinator/state.json`，以及它的私有工作目录 `~/.dsh/main-coordinator/workspace`（仅作为 cwd，不是工作区）。

停用：在 **Plugins** 里关闭 **Main Coordinator**，或从 profile 移除 `dsh-main-coordinator`。停用只撤掉工具、提示与 relay；主协调线程及其历史都会保留。

**升级（≤0.1.1 → 0.1.2）**：旧版创建的“主协调台”工作区登记会被自动移除（目录与所有会话日志保留），主协调线程归入“未分组”并置顶。原工作区里的其他线程也随工作区一起进入“未分组”，它们仍是普通线程（不是主协调），需要时可在侧边栏里移动或归档。

## 使用

打开 **《主协调 · Main Coordinator》**，把它当规划窗口用，例如：

- 「列出所有正在跑 1Password 相关任务的线程，把结果汇总给我。」
- 「把 X 项目的验证拆成两部分，分别派给这两个线程，都完成后告诉我。」
- 「给 `2026-12-17 dsh` 工作区新建一个线程做这件事：……」
- 「这份回报不对，去读一下那个线程，然后告诉 worker 具体要改什么。」

主协调通常会先用 `mc_layout` 看全局，再用 `mc_list_threads` / `mc_search_threads` 找目标、`mc_read_thread` 读上下文、`mc_send_message` 或 `mc_spawn_thread` 派发，然后**立即结束本回合**——各线程的【线程回报】会自动作为新消息唤醒它继续处理。插件不提供任何阻塞等待工具：不要在一个回合里干等其他线程，否则其他线程和新消息都会被卡住。

**已完成线程**：标题以 `d `（小写 d + 空格，如《d Switch Gemini Ultra account in OpenCode》）开头的线程，是用户标记为已完成的。主协调提示会要求它在盘点、遗留项、待处理清单里一律 ignore 这类线程——只作历史参考，直到用户重新提起。

## 工具（只对主协调可见）

| 工具 | 作用 |
| --- | --- |
| `mc_layout` | 控制台总览：自己的身份、所有工作区与线程计数、正在运行的线程。只读，不唤醒任何线程。 |
| `mc_list_workspaces` | 列出所有工作区：名称、路径、id、线程数、置顶/归档。 |
| `mc_list_threads` | 按工作区（或全部）列出线程：标题、session id、运行/空闲、更新时间；支持 `limit` / `offset`。 |
| `mc_search_threads` | 跨工作区找线程：先走宿主全文索引（`sessionQuery.searchSessions`）；索引不可用时退化为扫描最近更新的线程对话内容（`sessionQuery.filterEvents`，有数量与时间预算），再退化为标题匹配。 |
| `mc_thread_status` | 线程状态摘要：运行/空闲、最近回合结局、最近一条用户/助手消息、是否有等待回报的派发。可一次查多个。 |
| `mc_read_thread` | 读取某线程最近 N 个回合（用户/助手文本 + 每轮工具调用次数），用于核对背景、进度与交付质量。 |
| `mc_send_message` | 向任意线程派发任务/追问/纠偏。`session_id` 或 `title`（可加 `workspace`）定位；默认 `steer`（空闲立即开工、忙时并入当前回合），`followup` 排到下一回合。 |
| `mc_spawn_thread` | 在指定工作区**新建**线程并立即派发首条任务（可给 `title`；`workspace` 省略时自动选最近更新的真实工作区；主协调目录与“主协调台”永远被拒绝）。 |
所有参数都通过宿主支持的 JSON Schema 子集校验（`type`、`properties`、`required`、`additionalProperties`、`enum`、`items`、`description`）。

**调度边界**：主协调线程只有这 8 个工具。`agent.ctx.tools.restrict({ allow: TOOL_NAMES })` 把 bash、文件、联网、子代理等执行工具从它的视图里移除；DSH 的 CUA provider 会为每个 agent 在自身工具层 include 一个 `cua_run_code`（`tools.restrict` 按设计不遮盖本 scope 自己的 include），插件会在协调线程上移除这个 include，并再加一层按名白名单的 `agent.ctx.tools.guard`——任何不是 `mc_*` 的调用都会被拒绝并提示「请派给工作线程」。调查、排障、修复、写报告、跑测试一律经 `mc_spawn_thread` / `mc_send_message` 外包；主协调只读线程与回报（`mc_read_thread` / `mc_search_threads` / `mc_thread_status`）并汇总答复。

## 回报机制（relay）

1. `mc_send_message` / `mc_spawn_thread` 投递前先 `relay.track(sessionId, { messageId })`。
2. relay 订阅 `session/event`。只有当被跟踪的 message id 真正被目标线程的某个回合消费（`agent/inbox/claimed`）并且该回合结束（`turn/end`）时才结算；人类在同一线程里发起的无关回合不会误结算。
3. 结算时生成 ≤1200 字符的回报：线程标题/id、工作区、结局（完成/失败/中止等）、摘要（优先取最后一段非空助手文本，否则退化为任务文本）、行动建议。
4. 同一时刻完成的多条回报合并成一条消息；投递失败按退避重试。
5. 投递走 `sessionController.resolveAgent(coordinatorId).followup(createUserMessage(...))`：协调线程忙时排到下一回合，空闲时立即唤醒。协调线程自己的回合会被跳过，也不会给自己发回报。
6. **重启恢复（补收）**：`board.json` 给每条派发记 `reported` 标记，`running` 行在重载后原样保留。插件加载和每 20 秒的扫描会用 `sessionQuery.readSession` 回放目标线程的会话记录：回合已结束 → 按真实结局补结算并回报（条目标 `重启补收`）；回合仍在进行 → 重新挂上 `turn/end` 实时跟踪；派发消息从未进入任何回合 → 报失败并建议重新派发。同一个 messageId 只回报一次（送达后才把 `reported` 写为 true）。

每次派发也会以 `status: "running"` 写入看板账本，并在生成回报的同一时刻结算（`done` / `failed` + 摘要）；协调线程的客户端细条在可见时轮询只读远程 `remote.mainCoordinator.board()`。没有 UI 的 profile（非 web）里工具照常工作，账本只是可选的只读视图。

## 状态与自愈

- `~/.dsh/main-coordinator/state.json`：`{ version, coordinatorId, workspaceId, updatedAt }`。`workspaceId` 仅为向后兼容保留，现在恒为 `undefined`。
- `~/.dsh/main-coordinator/board.json`：派发看板（`{ version, tasks }`，version 2；`reported` 标记回报是否已送达，`running` 行与未送达行不会被清理）。
- 插件加载时先移除遗留的“主协调台”工作区登记（`workspaceRegistry.delete`；目录与日志保留），再复用持久化的协调线程；若它被归档或不存在，则新建一个（`cwd` 为 `~/.dsh/main-coordinator/workspace`，**不**传 `workspaceId`），改名 `主协调 · Main Coordinator` 并置顶。
- 新建协调线程时，插件会**先**把 `coordinatorId` 写入运行时 state，**再**调用 `sessionController.create({ cwd: workspaceDir, sessionId })`，保证 `agent/created` 上的工具门禁能认出它是协调线程。（被 restrict 过的 agent 无法事后解除限制——restriction 与 agent 同生命周期。）
- 待回报记录（pending）与未送达队列（outbox）都可由账本重建：重启后 `restore()` 从 `board.json` 恢复 pending，`recover()` 用会话记录补收/重挂/判丢。看板里的「已中止」只在回合真的以 abort 类原因结束时出现，不再用于“宿主重启”这种未知结局。

## 项目结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | 插件入口（`name`、`inject: ['tools', 'systemPrompt']`、`apply`）：等待 `workspaceRegistry` / `sessionController` → 读取或创建协调状态 → 只给协调线程注入系统提示 → 注册工具 → 给非协调 agent 加工具门禁 → 启动 relay → 在 `agent/disposed` 等时机复查。 |
| `src/host/tools.js` | 8 个 `mc_*` 工具；会话目录合并 `workspaceRegistry` 工作区关系、`sessionController.list()` 摘要与 `sessionQuery.readTitleSnapshots()` 标题。 |
| `src/host/board.js` | 持久化派发账本（`board.json`）：open / settle / cancel / failSession / expire / list。 |
| `src/host/board-remote.js` | 只读 `board()` 远程（`remote.mainCoordinator`），供客户端细条读取。 |
| `src/host/relay.js` | 线程回报的跟踪 / 结算 / 合并 / 投递，并同步看板。 |
| `client.js` | 浏览器半边：在 `conversation.input.dock` 注册仅协调线程可见的「线程看板」摘要条（默认折叠），并在右侧栏注册可选「线程看板」标签页。 |
| `src/host/transcript.js` | 读取 `sessionQuery.readSession` 事件并折叠为回合（用户/助手文本、工具调用计数、结局映射、渲染、长度限制）。 |
| `src/host/message.js` | 用户消息构造、文本提取、时间与截断小工具。 |
| `src/host/prompt.js` | 主协调系统提示。 |
| `test/core.test.mjs`、`test/tools.test.mjs`、`test/board.test.mjs` | `node --test test/*.test.mjs`：转写折叠、relay 结算、工具契约、提示覆盖、看板账本与客户端注册。 |

## 权限与隐私

- **只**通过宿主服务（`workspaceRegistry`、`sessionController`、`sessionQuery`）读取本地会话标题与转写，不直接读取会话文件。
- 只写入 `~/.dsh/main-coordinator/state.json` 与其私有工作目录；置顶关系与工作区列表由宿主自己的 `workspace.json` 持久化。
- 只通过 `sessionController.resolveAgent(...).followup(...)` 向同一 DSH profile 内的线程发消息。
- 不发网络请求、不收集遥测。

## 已知限制

- **中文优先的提示与工具文案**：工具描述、工具输出与系统提示目前是中文；主协调会用你使用的语言回复。
- **搜索依赖索引**：当 session-query 索引被关闭（例如 `openAt: "never"`），`mc_search_threads` 的内容搜索只扫最近更新的 24 个线程（限定工作区时 40 个）、约 9 秒预算；更早的线程只能靠标题匹配。
- **纯文本**：`mc_read_thread` 返回用户/助手文本与工具调用计数，不含工具参数/结果、图片或附件。
- **守卫依赖宿主 API**：`agent.ctx.tools.restrict` 与 `agent.ctx.tools.guard` 是宿主公开 API；移除 CUA 在自身工具层的 `cua_run_code` include 依赖当前 DSH 的 tools 层内部结构，若未来 DSH 改动导致该清理失效，硬守卫仍会拒绝任何非 `mc_*` 调用（工具可能重新出现在列表里，但调不动）。
- **每个 profile 一个协调线程**，状态在 `~/.dsh/main-coordinator`。
- **UI 形态**：`线程看板` 的主入口是输入框上方的摘要条（默认折叠）；可选的右侧栏标签页只在使用时占据右侧栏（关闭即恢复原面板），不替换或修改现有面板。如果某个侧边栏插件隐藏或重排了置顶线程，协调线程可能只在“未分组”里可见。

## 开发

```sh
npm test          # node --test test/*.test.mjs（Node 20+）
node --check index.js
```

无构建步骤、无运行时依赖。在 DSH 中重载插件（或重启 profile）后生效。

## License

[MIT](LICENSE)
