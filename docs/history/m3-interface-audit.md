# M3 Step 9：当前接口、权限、最终边界与证据审计

基准：`a1c6fdeb4ed430c38dd0b6dcf202a25cea3bf133`，2026-12-08 UTC。本轮合并执行计划第 9 步的文档同步与接口/证据审计，并按用户明确授权独立提交文档（最终提交以 `git log -- docs/history/m3-interface-audit.md` 为准，避免自指哈希）；**不是用户 M3 接受、真实配置迁移、阶段 8 发布或跨平台验收**。生产/测试实现未因本轮审计修改。旧 A/B 的 prepared 注释和少数历史测试标签不表示当前生产未接线，应以装配图、注册与实际断言为准。

本机证据目录：`.pi/verification/m3-step9/2026-12-08T02-38-27-174Z/`。`inventory.json` / `test-index.json` / `inventory-source-sha256.json` 为实际源码 AST 提取；`contract-probes.json` 是合约层探针，不冒充 native/GUI 执行。最终运行链接、完成标记和摘要记录在同目录 `summary.json`；文档后补与生产/测试代码等价检查分开，避免自指 hash。

## 1. 正式切换范围与未变项

- `renderer/src/main.tsx` → `AgentApp` → `createAgentAppPorts`；本地/远程共用标准 store/replica/组件，正式图不导入旧 App/store、PiState/PiRecord、原生历史解析或 Raw JSON fallback。preload 的 `agent` / `agentState` / `agentTerminal` 只桥接，不能由 renderer 注入 backend/host/原生工厂。
- `main/applicationCore.ts:getAgentManager` 注册唯一生产 `PiAgentBackend`（`pi` / `default`），同一个 AgentManager/原生 Pi owner/Outbox/审批仲裁器；无环境变量/配置/CLI fixture 激活口。测试只经 scripts 的服务依赖注入非 Pi 身份；多 backend/profile/无保护/通用表单的 fixture 证据不等于生产后端支持。
- Core 静态装配 `registerAgentWorkspace`、bootstrap、新 state、`createAgentHostProtocol` 与 `createAgentRemoteClient`。无 Pi 时仍能进设置/查看 backends；动态 Pi/Node 选择只影响新 detect/create，不重启既有 writer。
- 旧 LegacyPiFacade 和旧 App/store 源码仍为本地兼容/测试保留，不是新 renderer 或 v3 的 fallback；整体删除旧源码属于后续清理，不在这次文档任务内。
- `spi-agent-state.json` 只存本机 layout/pins 与 client 的 host 布局、受限初始化来源元数据，不存可执行路径、provider/秘密、runtime/generation 或内存草稿/队列。一次导入后旧 layout/pinned/layouts 不写穿；**Pi/Node 选择和配对记录仍有明确的旧文件 writer 例外**。详见 [配置](../configuration.md)。
- 当前 v3 拒绝 v2/未知方法，不静默降级；版本升级不主动删除有效配对。断线不重放写、不自动 reopen，恢复替换不自动重绑旧 PTY，交付不确定不自动重试。schema/能力 UI 不是最终权限边界。

## 2. 权限和能力

### 2.1 本地、control、viewer

| 范围 | 本地主窗口 | v3 control | v3 viewer |
|---|---|---|---|
| 标准 11 个 read 调用 | 当前 host | 当前绑定 host；target 需已知 generation | 同左；读/订阅不创建 writer |
| 标准 27 个 control 调用 | 当前 host，各自准入 | 当前连接/roleVersion + 各自准入 | handler 前拒绝 |
| `agent:unsubscribe` 单向消息 | 只撤自己的兴趣 | 只撤当前连接的兴趣（可撤 retiring 旧代） | 同左 |
| 全部终端调用/单向消息（包括 get） | 本窗口 owner + binding | control + device owner/current connection/token | 拒绝；零 controller 终端广播 |
| `app:home` / `fs:list-dirs` / `fs:list-files` | 本机目录 | **host** 目录辅助读 | host 目录辅助读 |
| `agent-state:*` / `agent-state:changed` | 本机 local scope | 不跨网络；远程窗口仅用 client 本地 host-bound scope | 同样不跨网络；UI 不 autosave，不是 host 写权限 |
| 外观/语言/窗口 | 当前电脑 | 远程窗口用 client 的设置 | 同左 |
| Pi/Node 路径、应用更新、配对/撤销/forget | 相应电脑本地主窗口 | 远程窗口不转发、不显示本机编辑 port | 同左 |

`checkHealth` 是 control，因为校准会影响冻结/队列；`executionConsent` 也是 control，不能把 `agentApi.ts` 内用于返回不确定性分类的 `reads` 数组误当远程权限。准绳是 `AGENT_CALL_POLICY`。只有明确的模型/命令/用量 read probe 可以学习 unknown；unknown 执行不做试探性任务。

read-only 是当前连接角色，不是永久访客账号；FIFO 晋升可能授予 control。已配对 control 等同在 host 使用 sPi/终端，目录辅助读也不是共享目录沙盒。合法历史/工具输入输出/图片可能敏感；白名单限制 DTO/路由，不是全文秘密过滤器。

### 2.2 Pi 能力声明及限制

声明源：[capabilities.ts](../../src/main/agents/backends/pi/capabilities.ts)；主进程 `requireAgentOperation` 校验操作存在性及所有已提供的 verified scope；partial 必须有**准确匹配 operationScopes 的显式 scope**，supported 也不免除已提供 scope 的匹配。renderer 只能提供操作入口，不授予 scope。能力声明与本次 ready/live UI/Stop/健康/transition/队列准入是独立条件。

| 能力 | Pi 声明/发现 | 当前限制 |
|---|---|---|
| core.submit / cancel / interactions / snapshots | scoped partial | 原生 prompt / abort / 四种 Pi 询问 / response-boundary read；cancel 为 request-only，不当作工具已停止 |
| images | partial `native-inline-images` | 内联图片；不承诺任意外部 URL/缺失历史资源可恢复 |
| models / options | unknown → read probe supported，拒绝时 unsupported | opaque model key / editable options；不是原生 provider/config 隧道 |
| history | partial `native-session-messages` | catalog/原生历史；owner fence 期间不列出未证实条目 |
| steering / followUp | partial `native-steer` / `native-follow-up` | 直接 native handoff，与 GUI Outbox 区分；收到 queued 不重放 |
| nativeQueue | partial `queue_update` | 权威观察，只读；缺席不是已知为空 |
| returnQueuedMessagesOnCancel | partial `clear_queue.text-only` | 只消费实际 receipt，不编造返回图片或重复文本去重 |
| commands | unknown → read probe supported | 显示 label，调用 opaque ID；未知命令不作为通用 native tunnel |
| contextUsage | unknown → supported/partial | 原生估算；未知显示未知，不累计代替 context |
| compaction | partial `native-compact` | 独立严格手动准入/单飞；自动压缩 steer 保留同轮语义，不泛化为完整 CLI overflow E2E |
| naming | unknown → partial/unsupported（已发现临时命名 bridge） | 使用会话模型，预览不自动 rename、不写聊天；需要 control，可能调用模型 |
| recovery | partial `explicit-owner-recovery` | 真实旧 writer 退出/排空后替换；缺历史拒绝，failed 仍可管理 |
| historyRename / historyDelete | partial scoped live+offline name / checked-trash | 原生文件权威/锁与当前 caller；trash 后快捷引用可能 cleanup-pending |
| fileChanges | partial `successful-edit+write-input` | 仅成功 edit/write 的已知输入/native diff，不猜任意工具文件变更 |
| safety.oneShotApproval | partial `permission-modes.select.allow-once` | 格式识别非来源认证，只答一次 Allow，不答 persistent/bypass；不覆盖直接拒绝 |
| safety.preExecutionGate + gateWhenNotReady / gateWithoutLiveUi / gateWhileStopped / gateDuringTransitions | partial，scope `temporary-bridge.tool_call+user_bash` | 实际 bridge + host 当前安全事实；不是 OS 沙盒。selected/available/effective 分开；未知拒绝 |

## 3. 公共 schema、共同准入和最终边界

共享 schema 为 [api.ts](../../src/shared/agent/api.ts)、[bootstrap.ts](../../src/shared/agent/bootstrap.ts)、[terminal.ts](../../src/shared/agent/terminal.ts)、[events.ts](../../src/shared/agent/events.ts)、[messages.ts](../../src/shared/agent/messages.ts)、[interactions.ts](../../src/shared/agent/interactions.ts) 与 [metadata.ts](../../src/shared/agent/metadata.ts)。

- **S（38 个标准调用）**：每行方法对应 `AgentApiCalls[M]`，在 [agentApiCodec.ts](../../src/main/agents/agentApiCodec.ts) 的 `requests[M]` / `returns[M]` 有独立入口，`requestData` 检查参数数量与严格调用字段，`replyData` 重建已审查返回字段。公开 error 仅五种 code，正文在窗口本地翻译；message model error 另有 code 白名单。tool.input/可见文本是合法内容，不声称被递归抹除。
- **L（本机状态）**：`AgentStateApiCalls[M]` + [agentStateApi.ts](../../src/main/agents/agentStateApi.ts) `requests[M]`；返回由可信 bootstrap 构造 typed view。它不是跨网消息，不能声称有 `decodeAgentReply` 的 state wire parser。
- **T（终端）**：`AgentTerminalApiCalls` / `AgentTerminalSendCalls` + [agentTerminalApi.ts](../../src/main/agents/agentTerminalApi.ts) `agentTerminalRequest/requests`；跨网回复还经 `terminalInfo`，事件经 terminal schema。
- **G（共同准入）**：[agentApi.ts](../../src/main/agents/agentApi.ts) 的 owner / agentCallerLease；[agentManager.ts](../../src/main/agents/agentManager.ts) 的 targetSession/withSession 再验当前 entry/projection/generation/management mode/native owner。调用 lease 随 AsyncLocalStorage 到实际写入；接受后属于 host 的清理/drain 另取会话级资格，不滥用旧 caller lease。
- **R（网络共同边界）**：[agentProtocol.ts](../../src/main/remote/agentProtocol.ts) `decodeAgentCall/Reply/Event` + policy；[agentHostProtocol.ts](../../src/main/remote/agentHostProtocol.ts) `envelope/scope/invoke/send` 在 paired/ready/current connection/roleVersion/known target 检查后才调用 handler，等待后和 RpcReply.finalize 再验。sender queue-head 和每个加密帧复验，过期 read 剥离正文、已发生 control 回执不确定，不自动重试。

最终边界缩写（与每行 S/L/T/G/R 合用，不表示只靠这个点就足够）：

| ID | 最终读取/内存提交/实际写入或发送位置 |
|---|---|
| B0 | Agent API `lease.assertCurrent` → `replyData`；远程 `RpcReply.finalize/allowed` → `RpcPeer.write` → `SecureChannel.send` 队首与逐帧 guard |
| B1 | manager.openOrAttach 共享 flight/活 waiter → Pi resolveSelection/validate → [runtime.ts](../../src/main/agents/backends/pi/runtime.ts) `assertAgentOperation` 后 spawn；有 ref 先经原生独占文件权威，不按 cwd 猜身份 |
| B2 | SessionProjection response-boundary synchronize / bounded eventsSince / 按 owner 注册的 subscribe；不执行任务或 reopen |
| B3 | manager.closeSession/recover 的同步 freeze、host-owned management.close/recover、beforeRecovery/beforeBindingReplaced；旧 writer 真实退出/尾流排空，flush→代际屏障 |
| B4 | manager.executionConsent/confirmExecution 当前 principal、generation、protection fingerprint；仅 host 内存 challenge/consent，不持久化、不授予 YOLO |
| B5 | [messageQueue.ts](../../src/main/agents/messageQueue.ts) submit/nonce/revision → PiManager Outbox deliver 最终事实 → `handoff.canHandoff/commit` → 原生 prompt 首次写；接受后后台 drain 用当前 host UI/owner |
| B6 | Pi backend optional send/invoke/compact/naming 经各自 per-operation policies，await/UI callback 后复验 → PiManager.executionCommand → PiRuntime.sendCommand `assertAgentOperation` 后 stdin.write；不确定不回放 |
| B7 | host lifecycle Stop/clear_queue/交互取消/abort 的原顺序与实际 receipt；同一次调用返回不等于工具终态，不从 snapshot 恢复内容 |
| B8 | [interactionManager.ts](../../src/main/agents/interactionManager.ts) 单次仲裁/到期 → prepare/write 回调 → PiManager.prepareResponse 当前 lease/安全事实 → stdin；普通反馈和 Block/Cancel 不误升为执行批准 |
| B9 | 当前 manager/Pi owner 的 setAutomationEnabled 与安全策略；自动答复到 B8；选中开关不是执行 grant |
| B10 | MessageQueue.mutable/update/finishEditing/cancel/resume 的 revision/dispatching/paused 检查；首次 handoff 后不可撤回 native 已接受内容 |
| B11 | Pi 模型/选项/命令 descriptor 私有 key 映射与 scoped operation；读取是 native get_*，写仍过 B6，GUI 不解释 provider/native DTO |
| B12 | AgentCatalog.list/resolve → Pi catalog/historyVisible 或 checkedSessionFile；canonicalize 不是列举门控，最终 open/mutate 再验 file owner/claims |
| B13 | [agentCatalogState.ts](../../src/main/agents/agentCatalogState.ts) available/lease/aliases/native mutation → [sessionHistory.ts](../../src/main/agents/backends/pi/sessionHistory.ts) / sessionFiles 的最终 file/lease → trash；host bootstrap.removeReferences 只写新状态，partial receipt 可显式 cleanup |
| B14 | [agentBootstrap.ts](../../src/main/config/agentBootstrap.ts) owner/host/decision/claim/restore/version/lease → [agentStateStore.ts](../../src/main/config/agentStateStore.ts) strict writer → [atomicJson.ts](../../src/main/config/atomicJson.ts) 当前磁盘事务/0600 临时写/fsync/rename。初始化则由 legacyAgentImport 原子 prepare/来源再验/规范化备份完成 |
| B15 | terminal API 的 active/owned/incarnation/slot/token/当前 caller 同步检查 → TerminalManager spawn/write/resize/ACK/close；输出有最终 owner/attachment lease，恢复开始即 retire 旧 PTY |
| B16 | [agentRemoteMetadata.ts](../../src/main/config/agentRemoteMetadata.ts) 当前磁盘 host 原子 patch/remove；forget 先 close host + 提交配对删除，再尽力清新 state；保留旧 layouts/unknown，不从启动缓存覆盖 |

### 测试证据缩写

- **V**：本轮纯合约探针：全部 38 的有效请求、额外字段/参数数量拒绝、返回 allowlist/错误 code 拒绝，11 read 可到 stub/27 control 对 viewer 零 transport；7 terminal control/严格形状；18 公开 change 与未知/context/旧事件拒绝。**V 的 read transport 是故意失败的 stub，不是实际主机功能通过。**
- **A**：`scripts/agent-local-api.test.cjs`，正式 core/preload 的严格 DTO、scope、白名单、unknown writes 零副作用、队列 revision、答复单次/receipt、跨主机隔离及旧旁路拒绝。
- **M**：`scripts/agent-a-review.test.cjs` 与 `agent-manager.test.cjs`/其 fixtures：await 后 caller 失效零写、已提交 close 不被 caller 中断、共享 open、管理状态、consent、host queue/操作策略。
- **P**：`scripts/pi-backend.test.cjs`：逐 unknown gate 零执行 RPC，11 个原操作策略、priority/compact/naming/Outbox 最终 callback、真实 adapter 方法/ACK/图片、原生 queue、模型 key、四询问、history/异常与 lifecycle 回归；合成 native host，不冒充真实 Pi。
- **B**：`scripts/agent-bootstrap.test.cjs`、`agent-state-store.test.cjs`、`legacy-agent-import.test.cjs`：11 本机状态方法、实际 bridge/coordinator/原子磁盘，早 autosave、跳过/损坏/版本/来源变化、跨窗/跨 host/lease/retry/forget 原字节反例。
- **T**：`scripts/agent-terminal.test.cjs`：7 终端方法，strict DTO 零 manager/PTY、副作用 owner、token/seq/ACK、恢复/释放/迟到调用；`agent-terminal` 本组含合成 PTY，不当作实际 shell。
- **N**：`scripts/agent-v3.test.cjs`：实际 Noise/TCP/HostService/registry（合成 backend/PTY），known scope/interest、同设备 control/viewer、模型 await lease、sender-head/逐帧拒绝、零发送字节、终端恢复成功/失败、FIFO/慢 peer/版本/重连无重放。
- **S**：`scripts/agent-store.test.cjs` / `agent-projection.test.cjs` / `agent-gui.test.cjs`：正式 reducer/store/SSR、epoch 与 ready-layout/autosave、reason 升级/只读 resync、操作 receipt/草稿/UI、元数据不遍历 transcript、交互表单和 renderer 图隔离。
- **I**：`scripts/pi-backend-native.test.cjs`（真实生产 backend/Pi）与 `pi-context-ownership.test.cjs`（56 项实际 owner/terminal 围栏矩阵，modelCalls=0）；保留 completion、claims、后台切换/ready-before-terminal、并发/嵌套、缺历史拒绝等 M2 边界。
- **G**：`scripts/pi-backend-smoke.cjs` 完整 13 套正式生产 renderer/preload/core + 真实 Pi + loopback 模型/v3/private display；`remote-smoke.cjs` 多 Electron/真实 host Pi/PTY、viewer、old bypass、drop/off/on/revocation。`agent-remote-smoke.cjs` 是独立正式产物 + 注入 fixture 的 launcher/双 v3 gate，不混作真实 Pi。

## 4. 全部标准 Agent 调用（S + G/R；共 38）

下表逐行方法与 `AGENT_CHANNELS` 对应。正/反列指业务执行的具体测试族；每行另有 V 的 schema/返回/客户端权限负例，不声称全部 38 都各有独立真实模型负例。

| 频道（方法） | v3 | 额外准入与最终边界 | 正例 / 反例 |
|---|---|---|---|
| `agent:backends` (`backends`) | read | 注册表 detect、availability；B0，无 spawn | A/P/G 无 Pi 设置可用 / V、P passive/rollback |
| `agent:list` (`list`) | read | B2/B0；返回已打开 binding，同时建立远程 known scope | A/N/G / N 未 known target、未 hello 零 handler |
| `agent:open` (`open`) | control | backend/profile/ref 一致，共享 waiter；B1/B0 | M/S/I/G 共享/重复点击 / A 额外 command/env、N viewer、I 独占/fence |
| `agent:snapshot` (`snapshot`) | read | 代际、core.snapshots；管理失败态有独立 read 路径，native 仍可能不可读；B2/B0 | A/S/I / A 陈旧代际、S in-flight conflict/overflow |
| `agent:events-since` (`eventsSince`) | read | 当前 target/revision、重放预算；B2/B0 | S/N 增量游标 / S gap/overflow/cross-gen |
| `agent:subscribe` (`subscribe`) | read | 当前代际，每 owner/session 幂等、兴趣上限；B2/B0 | A/N / N 无兴趣零发送、viewer不 open |
| `agent:close` (`close`) | control | binding 必须当前；host-owned cleanup，B3/B0 | M/I/G / M caller 失效、S failed close；不把公开 stale close 当成功 |
| `agent:check-health` (`checkHealth`) | control | 独立 management 非 recovering/closing；B3/B0 | M/I/G / P 过渡/旧 probe、N viewer |
| `agent:recover` (`recover`) | control | management 单飞、有效保存历史；B3/B0/B15 | M/I/G / I 缺历史/未到 terminal、N 旧 PTY/ACK |
| `agent:rename` (`rename`) | control | live name 校验/原生 owner，提交后 liveRenamed 发布可证明 metadata；B6/B13/B0 | M/I/G / P await owner更换、M caller失效；metadata别名读取失败不回滚已提交的live名 |
| `agent:execution-consent` (`executionConsent`) | control | 已知 unprotected 当前代际/principal；B4/B0 | M/S / M unknown/protection变更/旧挑战 |
| `agent:execution-acknowledge` (`acknowledgeExecution`) | control | challenge 单次、当前 owner/generation/fingerprint；B4/B0 | M/S / M 错 owner/旧 gen/关闭后失效 |
| `agent:pins` (`pins`) | read | host bootstrap/state 可用；B13/B0 | A/B/G / B 未 ready/坏新state不建文件 |
| `agent:pin-toggle` (`togglePin`) | control | ref exact/canonical；去掉精确 stale pin 不需 reopen；B13/B14/B0 | M/B/G alias / B 旧字段/其它host不变、P file权威 |
| `agent:cleanup-deleted` (`cleanupDeleted`) | control | 当前进程 receipt ID，只清快捷引用；B13/B14/B0 | S/B / S 只 retry cleanup 不重复 historyDelete、未知 ID |
| `agent:submit` (`submit`) | control | core.submit/images/safety/enqueue；B5/B0 | A/P/G / A unknown safety零入队、P 最后写前门控 |
| `agent:steer` (`steer`) | control | scoped steering/images、deliver gate；B6/B0 | P/G 同轮 native queue / P manual/unknown compact、不确定不重放 |
| `agent:follow-up` (`followUp`) | control | scoped followUp/images、deliver gate；B6/B0 | P/G read-only native queue / P receipt不确定、S 不复制 Outbox |
| `agent:cancel` (`cancel`) | control | core.cancel/live owner；B7/B0 | A/P/G 实际退回 / A/S 仅消费本次一次、P abort失败不假确认 |
| `agent:answer` (`answer`) | control | 当前 pending、field/choice/deadline；非 deny 审批额外 deliver gate；B8/B0 | A/P/G / A 错字段/重复、P Stop/unknown/迟到/手动Block |
| `agent:automation` (`setAutomation`) | control | host safety/allow-once scope、selected不等于effective；B9/B0 | A/P/G / P unknown/unsupported/降级零自动 Allow |
| `agent:messages-edit` (`editMessage`) | control | 可编辑项+当前 revision；B10/B0 | A/S/G / stale revision、dispatching 不可编辑 |
| `agent:messages-update` (`updateMessage`) | control | 内容/图片验证、editing/revision/images capability；B10/B0 | A/S/G / 旧 revision、容量/图片/最终 owner |
| `agent:messages-finish-edit` (`finishEditing`) | control | 当前编辑项/revision；B10/B0 | S/G 取消编辑保留原项 / revision/dispatch 反例 |
| `agent:messages-cancel` (`cancelMessage`) | control | 当前可变项/revision，只删未 handoff记录；B10/B0 | A/S/G / 旧 revision，不伪造撤回 native |
| `agent:messages-resume` (`resumeMessages`) | control | 当前会话操作 gate；B10→B5/B0 | S/P/G / 没合法 UI/暂停/失败项不自动回放 |
| `agent:models` (`models`) | read | 明确 read probe/verified scope；B11/B0 | A/P/I/G / unknown write不执行、native extra剥离 |
| `agent:model-select` (`selectModel`) | control | 当前 descriptor opaque key/scoped models；B11/B6/B0 | A/P/G / A 原生 provider字段、N await失权零写 |
| `agent:option-set` (`setOption`) | control | scoped options/实际可编辑选项/值；B11/B6/B0 | A/P/G / P 独立准入/未知level，不开放原生命令模板 |
| `agent:commands` (`commands`) | read | 明确 read probe/scoped commands；B11/B0 | P/I/S opaque labels / 未知/错误命令列表受控 |
| `agent:command-invoke` (`invokeCommand`) | control | 已发现 opaque ID + argumentsText、deliver；B11/B6/B0 | M/P/I/G handled / 错 ID/降级/本次lease、不重放 |
| `agent:context-usage` (`contextUsage`) | read | 明确 read probe/scoped usage；B11/B0 | A/P/G / P 换代/unsupported、S state回显零查询循环 |
| `agent:compact` (`compact`) | control | scoped compaction、安全/健康/空闲/询问/Outbox/单飞；B6/B0 | P/I/G / P 逐事实拒绝、S 拒绝保留draft/images、N viewer |
| `agent:suggest-name` (`suggestName`) | control | scoped naming、语言、独立 naming gate；B6/B0 | P/I/G 预览不改名 / busy/错误bridge/owner换代、无 raw body |
| `agent:history-list` (`historyList`) | read | 注册 backend/profile、目录/limit、native visibility；B12/B0 | A/I/G / I uncertain/transition文件不列出 |
| `agent:history-resolve` (`historyResolve`) | read | owning backend canonical reference/checked file；B12/B0 | A/P/G alias / 非注册/错误profile/非会话文件 |
| `agent:history-rename` (`historyRename`) | control | state预检 + scoped historyRename + owner/file；B13/B0 | M/I/G live/offline / 坏state/claim/路径、原文件保留 |
| `agent:history-delete` (`historyDelete`) | control | state预检 + scoped historyDelete + stop writer/trash；B13/B0 | B/I/G / 预先坏state拒绝、trash失败、已删后cleanup-pending |

### 单向 unsubscribe

| 频道 | schema/准入/最终边界 | 正例 / 反例 |
|---|---|---|
| `agent:unsubscribe` | `targetData`，read；只删除调用 owner 的准确 generation grant；R.drop / Outbox.discard，不能撤另一连接兴趣 | A/N 幂等、同设备独立兴趣 / N retiring旧代撤销丢尾流/屏障、不影响 replacement |

## 5. 本机状态 API（L；全部 remote:false，共 11）

requireLocal/main frame/live window + main-owned windowHost，caller 不能自带 hostId；远程窗口是在 client 本地调用此桥。B14 为所有写的磁盘终点。caller 在初始化 await 时释放后不能恢复 incarnation/scope/lease。业务拒绝以 typed status/reason 返回，不排队重放旧 snapshot。

| 频道（方法） | 额外准入/最终边界 | 正例 / 反例 |
|---|---|---|
| `agent-state:get` (`get`) | prepare 可开始一次初始化，再给本 scope view | B 并发window单飞 / released window、坏源不静默skip |
| `agent-state:retry` (`retry`) | 显式重试初始化/来源检查，不重放早 autosave | B 失败后修复重试 / 新state损坏/新版schema不覆盖 |
| `agent-state:skip-sources` (`skipSources`) | 本机 local host、当前 decisionId、只能选择当前坏源；B14 | B per-source skip / 远程窗口canDecide:false、迟到/部分/已修复源不丢 |
| `agent-state:dismiss-notice` (`dismissNotice`) | 仅本进程展示；remote scope仅dismiss remote来源 | B / 不等于skip、不改来源baseline/原文件 |
| `agent-state:restore-begin` (`beginRestore`) | initialized/paired scope单一restorer lease；只发claim计划，不启动writer | B 多window竞争 / 早调用不触发初始化、另一owner held |
| `agent-state:restore-claim` (`claimRestore`) | 当前 owner/lease/item单飞；ready仅显式retry失败项 | B / duplicate claim、旧lease、released restorer不自动open无ref |
| `agent-state:restore-report` (`reportRestore`) | 只有claim owner能报 outcome/target；ready成功使旧版本失效 | B / 非claim owner、late报告、旧快照不得复活placeholder |
| `agent-state:restore-complete` (`completeRestore`) | 全部items终态、无在途claim后ready | B / incomplete、stale lease、release中断 |
| `agent-state:autosave-acquire` (`acquireAutosave`) | ready + caller已hydrate的准确version | B/S / 早写、stale-version、不合格新state |
| `agent-state:layout-save` (`saveLayout`) | 当前lease/version +严格layout/placeholder；B14同步提交或丢弃 | B/S/G / 缺失保存项不被空autosave删、epoch/reject重试、新state故障 |
| `agent-state:unavailable-discard` (`discardUnavailable`) | 当前lease/version，item确为unavailable且未claimed；B14 | B/S / 只能显式丢弃，不能删除别的/在恢复中的项 |

状态变更事件 `agent-state:changed` 无 payload，按本机 scope 通知活窗口再 get；不进入 v3 白名单。pins 与删除引用用 host 本地 scope；远程 client 自己的 reference 清理与配对忘记依 B16，不能替 host 造新状态。

## 6. 终端 API（T + G/R，全部 control，共 7）

| 频道 | 额外准入/最终边界 | 正例 / 反例 |
|---|---|---|
| `agent-terminal:open` | 当前 active binding，cwd取host，生成不复用slot，B15 | T/G 实际PTY / strict DTO零spawn、owner/恢复重入无orphan |
| `agent-terminal:attach` | 当前 generation/terminal/device owner；旋转token再释放history/输出，B15 | T/N/G重挂 / 同设备viewer、旧connection/旧token零流 |
| `agent-terminal:get` | 当前 generation + terminal owner；active外无新PTY，B15 | T/G / 其它owner返回conflict；viewer即使只读也拒绝 |
| `agent-terminal:close` | slot/terminal/generation和owner；旧terminal无匹配是no-op，B15 | T/G / late close不能杀replacement，错owner拒绝 |
| `agent-terminal:write` | 同步复验target/terminal/token/current caller/non-detached、B15→PTY.write | T/N/G / viewer/失权/恢复/旧token无副作用 |
| `agent-terminal:resize` | 同上，严格cols/rows；B15→PTY.resize | T/G stty尺寸 / malformed/stale/no-owner拒绝 |
| `agent-terminal:ack` | 同上，正seq/packet-counter；B15→PTY.ack | T/G背压 / 旧ACK/跨代/旧token不得放行新终端 |

隐藏终端不杀进程；短断线 device grace 只允许原 owner 的显式重挂，不向接管viewer广播。recover 开始即关闭旧代，成功/失败都不恢复。OS 无法确认的外部子孙工具不保证全部停止。

## 7. 事件 schema → 发送资格 → 最终写

| 公开频道 | schema 与发送资格 | 最终边界 / 正反测试 |
|---|---|---|
| `agent:event` | `AgentSessionEvent` + `publicEvent`；paired/ready/current、准确target/generation、当前connection的active interest | SessionProjection→agentApi.subscribe→R.emit/content→AgentPeerOutbox→Rpc/Secure逐帧；A/S/N/G 的合法delta与unknown/no-ID/uninterested零host字节 |
| `agent:binding-replaced` | `AgentBindingReplaced` + decode一致性；old-interest、合法旧gen退休grant；新gen严格增大 | beforeReplacement flush old → 单次barrier → 清兴趣；N/G成功/失败、退订丢barrier、不跨代喂新内容 |
| `agent:catalog-changed` | `AgentCatalogChanged` + decode，invalidated/renamed/deleted，hostEpoch/revision；当前配对ready读连接，不要求session interest | B13→workspace本机host窗口/remote.broadcast→R当前资格→sender；M/B/N/S/G，标准ref/cleanup，无旧native path事件旁路 |
| `agent:pins-changed` | `AgentPinsChanged` + decode，hostEpoch/revision、可选backend/profile；metadata读策略 | B13/B14→同上；M/B/N/S/G，viewer允许标准metadata，unknown额外字段不泄漏 |
| `terminal:event` | `AgentTerminalEvent` data/exit/error，generation/terminal/token；control + 指定owner/current attachment，禁止device广播 | B15.deliver捕获caller/token lease→R.owned→sender；T/N/G，同设备viewer/失权/恢复后零旧流 |

下面 18 个公开 change 类型全部通过 `agentApiCodec.change`，通道仍统一为 `agent:event`，不能因类型合法而跳过上表发送资格：

| change.type | schema/投影语义 | 正例 / 反例 |
|---|---|---|
| `message` | replace稳定message ID/blocks/ending code | V/A/S/P/G / 旧native/provider字段剥离、父关系错误失同步 |
| `block` | append或replace，指定messageId/blockId/index，不改“最后一块” | V/A/S/P/G / 错parent/index、duplicate/revision gap |
| `tool` | replace工具快照、status/output/fileChanges | V/S/P/I/G / 失败不猜diff，运行中进度仅合法相邻合并 |
| `tool-output` | append指定tool/block | V/S/P / parent冲突/错工具不拼接 |
| `history` | 权威replace messages/tools | V/S/P/I/G / 删除内容不复活，active边界不猜同文消息 |
| `state` | execution/transport/compaction/task分开，小型metadata | V/S/N/G / disconnected不能恢复游标、旧gen/迟到状态拒绝 |
| `identity` | backend/profile/session不换属，durable reference明确发布 | V/S/P/I/G / 跨owner身份拒绝、未落盘不伪造ref |
| `capabilities` | typed capability+scope/evidence，伴随automation同revision | V/A/S/P / unknown/降级fail-closed，metadata不复制历史 |
| `interaction` | feedback/tool-approval字段/必填/默认/deadline，replace单ID | V/A/S/P/G / malformed/错答案/过期/重复不答 |
| `interaction-result` | 最小完成id/resolution/scope/tool，不含用户答案 | V/S/P/G / 不变成pending、无按钮/无transcript map重建 |
| `notification` | id/level/public message，不是原生控制通知 | V/S/P/G / bridge/token/private通知不投影 |
| `diagnostic` | 受控code/category，malformed触发resync | V/A/S/P / 未知native body不Raw JSON回显，零历史Map重建 |
| `invalidated` | 仅 history-changed，要求只读刷新 | V/S/P/I / gap期间不自动open/重放写 |
| `snapshot` | generation/revision/identity/完整标准内容原子安装 | V/A/S/I/G / 旧epoch/旧gen/小于buffer floor不安装 |
| `synchronization` | ready或resync-required及原因 | V/S/N / metadata不越权回ready，原因升级不丢 |
| `automation` | selected/available/effective与reason | V/A/S/P / unknown、无UI、Stop、换代时不得假生效 |
| `lifecycle` | opening/open/closing/deleting/recovering/closed | V/M/S/N/G / 尾流→close顺序、清理前冻结、关闭终态不复活 |
| `queue` | GUI Outbox version/paused/items/revision | V/A/M/S/P/G / native已接受队列不混入，旧ACK/编辑revision不覆盖新状态 |

`context` 只属 backend ingress 的响应帧边界替换；owner 应用后发标准 snapshot，`decodeAgentEvent` 拒绝把 context 直接上网。`coalesced:'tool-progress'` 与 previousRevision 仅覆盖同target同工具相邻累积快照；automation/synchronization companion、文本、另一工具、close/barrier都强制单槽flush。撤销/退订只discard，不以flush漏尾流。N 的真实 Noise sender 字节计数证明 host 零发送，不以 client 丢包代替 host 安全证明。

## 8. 辅助通道、机器服务与旧旁路

| 接口/事件族 | 路由与最终边界 | 正/反证明 |
|---|---|---|
| `app:home` / `fs:list-dirs` / `fs:list-files` | 明确raw-value read；host实际目录辅助读→decodeAgentReply；失败reject受控错误，不返回 `{ok:false}` 冒充空数组 | V/N/G 正常/不存在/断线，unknown未来频道拒绝 |
| Pi/Node `pi:find/pi:set-path/node:get-path/node:set-path/node:choose-path` | Core本机处理；四个发现/保存口明确remote:false，选择文件也不转发；保存使选择revision/cache失效，新spawn再验 | agent-launcher/pi-invocation-lifecycle、A/G 设置链；N/G远程路径零修改 |
| `settings:get/update`、window几何；settings变化事件 | 每电脑本机服务；remoteWindowInvoke仅将自身settings本地处理，UI以port注入，无host偏好写 | G六主题/语言/退出持久化、A/S不串host |
| `updates:get/check/install/restart` 与更新事件 | 本地主窗口/main-frame，显式安装/确认重启；无远程updates port，remote decode拒绝 | G current/offline/unsupported/checksum/ready，application-core退出计数 |
| `app:launch-request/app:ack-launch`、`app:launch-directory`、`app:quit` | launch本地ack/drain；remote返回null/undefined，不造host writer；remote quit只关本窗口，主机quit走统一manager计数和dispose | agent-launcher/agent-store/application-core/G，重复目录focus，不以cwd当session身份 |
| `remote:status/check-account/check-storage/host-enable/pairing-code-get/pairing-code/cancel-pairing/revoke/pair/connect/forget/window-info`；remote状态/窗口事件 | 配对/机器设置本机Core，Noise/HostService认证，B16；remote窗口仅window-info/appearance/state例外，不远控机器管理；不向协议注入hostId | B/N/G，TTL/一次码/used-clear、坏state仍forget、版本不符不清配对、FIFO/撤销/重连 |
| 旧 `session:* / messages:* / sessions:* / pins:* / layout:* / terminal:* / yolo:*` 和 `pi:event/session:closed/sessions:changed/yolo:changed` | 必要本地兼容仍有明确入口；v3 decode默认拒绝，legacy layout/pin写已退役，无新旧fallback/双写 | A/N/I/G旧旁路、unknown/no-ID、target不匹配、主机发送字节为零 |

这些既有本机服务不是 38 个标准调用的一部分，也不虚称每个都有新 Agent codec；其 M3 路由变化以上表与 Core 的 `remoteWindowInvoke`、`registerAgentWorkspace`、主帧检查和新 renderer 的实际 ports 为界。

### 8.1 v3 控制面与传输信封

这些不是新增 renderer IPC 方法；schema/门控分布于 HostService、Agent host/client protocol、RpcPeer 与 SecureChannel，N 的真实 Noise/TCP 证明不能被 V 的 transport stub 替代。

| wire 名称 | schema、准入和最终边界 | 正/反证明 |
|---|---|---|
| `remote.hello` | 已认证 Noise peer，仅本连接一次；请求 protocol/deviceName，必须 protocol=3；响应含 hostName/deviceId/access/connectionId/roleVersion/hostEpoch，client 严格字段/正整数/角色检查 | N/G 真实握手 / N pre-hello零handler/事件字节、v2不兼容/重复hello拒绝、不删除既有配对 |
| `remote.access` | access/control-or-read-only + 同 connectionId、严格递增 roleVersion；只发给当前paired/ready连接，client不接受旧/跨连接角色消息 | N/G FIFO接管、same-device隔离 / 失权pending写及旧token拒绝、重连不抢占 |
| `remote.bye` | 当前认证连接的退出意图，不接收session/host业务目标；撤本连接兴趣/terminal attachment，必要时释放device owner并选举；不允许再次hello恢复旧连接 | N/G 主动关闭/晋升 / N 旧连接重新initialize拒绝、其它连接兴趣不受影响 |
| `ipc.invoke` | 严格 channel/args/connectionId/roleVersion 信封，映射至 S/T/三个辅助读；R.envelope/handler/await后/RpcReply.finalize/Secure队首与逐帧复验 | A/N/G 标准正例 / unknown默认拒绝、sender-head读正文剥离、control不确定且不重放 |
| `ipc.send` | 同信封，仅 unsubscribe/终端三种send；role/target后同步调用实际send，未知/失效无副作用 | N/T/G / viewer/旧role/旧gen/旧token/未知send零写 |
| `ipc.event` | channel/payload只能是5个已列事件；host资格/interest或attachment lease，到sender每帧仍有效，client事件白名单第二防线 | N/G 合法进度/metadata/终端 / 未授权或未兴趣时host零字节，发到一半失权则关闭流防继续发送；已发送帧不能回滚 |

## 9. 证据、差异与当前限制

### 9.1 本轮核查和补测

- 已机械核对 38 个调用 = 38 个权限 = 38 个请求parser = 38 个返回parser；11 state 与 7 terminal 请求parser无缺项；57 个标准调用/单向消息入口（含沿用的 M2 标准口）逐项在本文列出（38+11+7+unsubscribe）。3 个辅助read与5个远程事件另列。
- 本轮纯合约探针枚举全部 Agent/终端 DTO 与公开 change 类型，零模型/生产写。它只补 schema/策略完整性，不能替代上述实际文件/PTY/Noise/Pi/GUI层证明。
- 发现的文档偏差已修：v2/新state位置、follow-up语义、恢复保留PTY、read-only/机器路径边界、旧白名单与发布历史。发现并补齐的证据缺口是评审修正后真实Pi/GUI/当前包的最终产物关联，未以旧 `38f56de` 摘要冒充当前产物。
- 基准 `a1c6fde` 的 B/A/baseline/v3/fixture 历史记录仍有效且独立；本轮补测使用相同生产/测试代码、临时 HOME/Pi/XDG/AppData、确定性 loopback 模型/Noise 和私有显示。命令、版本、完成标记、源/产物与本地测试archive摘要见证据目录 `summary.json`。文档后补不改变代码等价判断。

### 9.2 本轮执行账本（代码基准 `a1c6fde`）

| 执行内容 | 本轮完成标记 | 报告（`.pi/verification/` 下） |
|---|---|---|
| B / A / 完整隔离基线 / v3 | PASS；A13/13、baseline36/36、v3-23；含 TS/privacy/build/production graph | `m3-b/2026-12-08T03-08-35-200Z-BBAd2S/`；`m3-a/2026-12-08T03-08-35-346Z-f72cGs/`；`multi-agent-baseline/2026-12-08T03-08-35-618Z/`；`agent-v3/2026-12-08T03-09-54-136Z-jxaoEb/` |
| Pi 1.7 native / ownership / GUI-v3 | 21 / 56（modelCalls=0）/ **13/13** | `pi-backend-native/2026-12-08T02-40-15-251Z/`；`pi-context-ownership/2026-12-08T02-40-27-245Z/`；`pi-backend-smoke/2026-12-08T02-40-40-403Z/` |
| launcher 实际选中 Pi 1.8 native / ownership / GUI-v3 | 21 / 56（modelCalls=0）/ **13/13** | `pi-backend-native/2026-12-08T02-42-45-693Z/`；`pi-context-ownership/2026-12-08T02-42-57-743Z/`；`pi-backend-smoke/2026-12-08T02-43-11-446Z/` |
| 两版路径与方法探针 | 路径各17；method均auto queued/manual rejected、modelCalls=0 | `pi-session-paths/2026-12-08T03-02-27-754Z/`、`2026-12-08T03-02-31-901Z/`；`pi-steer-compaction/2026-12-08T03-02-29-108Z/`、`2026-12-08T03-02-33-249Z/` |
| 正式双 Electron fixture gate | 7/7，modelCalls=0 | `agent-remote-smoke/2026-12-08T03-02-38-141Z/` |
| 当前 Linux dir 分发 | 9/9，实际packaged Core/native PTY/外置MJS/安装链 | 本审计目录的 `dist-build.log` / `distribution.log`；离线环境失败另保留，不当作通过 |
| 新增纯合约审计 | 38 Agent +7 terminal方法、18公开change，全部PASS，模型/生产写为0 | 本审计目录 `contract-probes.json`；57入口表格与本地链接另外机械校验 |

本次指定边界审计未发现需要修改实现的新增可复现阻塞；这不构成无缺陷证明。定向回归当前为 store26、projection30、GUI9；3 MiB metadata 的零 whole-history clone/零审批结果及诊断 Map 重建检查仍通过。

精确命令（每个 selected launcher 都由报告核对实际包版本，不按目录名猜）：

```sh
export SPI_XVFB_BINARY=<private-Xvfb>
SPI_TEST_PI_PATH=<Pi-1.7-launcher> npm run test:pi-backend-smoke
SPI_TEST_PI_PATH=<actual-selected-launcher> npm run test:pi-backend-smoke
SPI_TEST_PI_PATH=<each-selected-launcher> npm run probe:pi-session-paths
npm run probe:pi-steer-compaction -- --launcher <each-selected-launcher> --node <selected-node> --user-data-dir <temporary-GUI-profile>
npm run test:agent-remote-smoke
npm run dist
# 分发测试父进程：env -i + 明确 PATH、临时 HOME/Pi/XDG/temp、空 npm 配置/自有 cache、显式 Pi/Xvfb，关闭 npm 更新通知；允许测试自有 loopback registry，不启用 npm offline。
npm run test:distribution
npm run test:agent-b
npm run check:privacy
git diff --check
```

AST/合约/汇总所用临时审计脚本副本保留在本机证据目录（`inventory-tool.cjs`、`contract-probes-tool.cjs`、`finish-tool.cjs`），不导入生产图、不进入 Git；其 proof scope 见各 JSON。分发首轮 `ENOTCACHED` 与修正后的实际成功日志均保留。

最终代码清单 SHA-256（不含后补文档）：`2f77abe5403784f4e7a9cbdf17e04369226af0432acc06e06cec5c6218da2dff`。

| 当前产物 | SHA-256 |
|---|---|
| `out/main/applicationCore.js` | `f5ccd48fc9a8ef2f4ddd5e70d23c47711f9325ccd72fe756c5eb86b7d7db3758` |
| `out/main/piAgentBackend.js` | `584a6a0306865e9553dbd2d7dc83f36f35586445f611d2a9f958cae0df6f5888` |
| `out/preload/index.cjs` | `05768f0bce9c5ea039551783d899d8c5004467ef854821952f00c2c53691774a` |
| `out/renderer/assets/index-BaZiEd2h.js` | `877f9e30755c9e0343cfb783d10ea85d44faf46271f04c6e949c3e25ed4bca03` |
| `dist/release/release-manifest.json` | `cc5f4722759c565dafdbbea76a37f540010deb9d3cbf6df2b53233ac4c3e81c8` |
| 本地Linux测试archive | `f8ac7e2630f3a6f80bcce1b7d34bd3cce2004796652e6b11472c2e09f5826d0b` |
| 本地测试ASAR | `8e5defd5578a07c66d33681f89cf6071246fd8abdda48646f575f326f46bf535` |

汇总逐项比较 native/ownership/两版GUI 报告中的产物摘要与当前构建，并从 ASAR 提取 Core/renderer/preload 及验证外置两 MJS 与构建相同；archive 实体、ASAR 与 release manifest 一致。文件名沿用项目 package version 的本地测试包，**不是改写公开 v0.3.8 Release 或执行新发布**。文档在测试后补写，只更新自己的 documentation manifest，不伪造生产代码或历史报告。

### 9.3 不扩大承诺

- 仅 Pi/default 是生产身份；其它 backend/profile/form/无保护形状只由 fixture证明。没有配置式任意命令模板、动态backend插件入口或第二套队列/owner。
- Windows/macOS、用户真实配置迁移、真实 provider/live Dev Tunnels、公开 Release/npm 安装或本次发布均未执行；历史平台/live结果不继承为 M3 通过。Linux dir 只是本地当前包回归，不是进入发布阶段。
- queued ACK/abort ACK 不证明所有外部工具停止；不确定交付不自动重试。草稿/Outbox/审批完成摘要/consent/challenge/cleanupId 为进程或窗口内存，不保证重启续接临时回执；不能为清理快捷引用而重复已经提交的文件删除。
- host 本机窗口或当前合法 control UI 是后台交付的必要事实，但不是排队任务原 submitter 的永久连接租约；viewer/仅paired/未subscribe不算合法执行UI。control 也不绕过每操作独立门控。
- 评审后 metadata 仍保持 transcript-size-independent；只读 resync 不重放操作。未知新方法/事件不靠前缀获得权限。
- 本审计是指定接口/边界和自动化证据的可追溯核对，不是通用安全认证或“所有场景无缺陷”的证明。**完成本页不等于用户接受 M3**；提交验收材料、任何commit/amend/合main/推送/发布仍需对应明确授权。
