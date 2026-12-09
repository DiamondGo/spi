# M3 A 包：标准契约、初始化、store/视图准备

本包按用户“全部完成 A 包，合并到一个 commit”的授权，包含计划第 **1–4 步**；父计划为 `21389cf`。不是 M3 整体切换/验收，不隐含 B/C、main 合并、推送、发布或阶段 8 授权。既有 M2 验收和原失败/补修证据保持原时点。

按用户后续授权 amend 的评审修订见 [A 包评审修复](m3-a-review.md)；原提交的技术证据保持原时点。修订后的 runner 含 review suite，共 13 个命令，须重新验证，不直接沿用原 12 命令结论。

## 激活边界

- 正式 renderer 的 `main.tsx` 仍引用旧 `App.tsx`，旧 GUI/v2 不切换、不自动降级/重配对，也不自动读写新状态。
- Core 已独立被动创建 manager/注册 Pi；标准 API 新增本地契约、可用性与管理能力。缺 Pi 不阻断注册；只有显式发现/创建才读取最新 launcher。
- `agentWorkspace.ts::registerAgentWorkspace` 是准备组合点，**不被旧生产 Core 导入/激活**。它组合真实 Agent API、state API、catalog/new-state 协调和 terminal API，供未来 C 接线及本轮正式 fixture 宿主复用。
- preload 有 typed `agentState` / `agentTerminal` 桥，但旧 Core 未注册这两个新服务；不存在环境变量、用户设置、任意 backend/code 模板或 fixture 生产加载入口。
- 所有新增 invokes/sends 均显式 `remote:false`。同设备连接授权、v3 event policy/PeerOutbox 属 B；正式入口/新写路径/v3 一起激活属 C。A 不把 v2 的已知迁移反例刷成 M3 已修复。

## A1：映射与失败基线

详见 [功能/权限/测试映射](m3-feature-test-mapping.md) 与 `scripts/fixtures/m3-migration-matrix.json`。27 组功能、11 当前反例、11 后续门禁有稳定 ID。A1 的首次观测保持历史含义；标准路径的 successor tests 在本包新增，不能以旧对象/SSR 或 client 丢弃推导正式 host/v3 通过。

## A2：manager、Pi 与调用边界

### 装配与动态 launcher

`applicationCore.ts` 显式 start 时被动注册 Pi，不 await findPi；`backends` 显式 detect 返回安全 availability，不泄漏启动路径/原生错误。每次创建/恢复解析最新 Pi/Node 一致选择；自动发现的正结果按 selectionRevision/手动 Pi/Node 路径在 Core 实例内缓存并同选择单飞，成功保存路径、入口消失或手动入口重新可用时重查，不缓存失败/null 或完整 invocation。显式 `pi:find` 仍重新发现；`PiLauncherSelection.validate()` 在实际 spawn 前拒绝过时选择，旧 writer 参数不变。Quit 使用 manager 的 backend-owned IDs 与标准 entry 去重集合、真实 Outbox 未交付数，文案为 Agent 会话/终端。

### 共享 open 与代际管理

- host `openOrAttach` 在独占 owner lookup **之前**按 backend/profile/后端规范 reference 登记单飞，逐个管理 caller 等待者。失去 A 不关闭仍由 B 等待/附着的 writer；全失效只回收本 flight 创建且未被接走的 owner。
- Pi 的 `resolveOpenReference` 先按明确 cwd 记住受限配置上下文，再由同一文件权威刷新/确认 live owner、复用 binding；不直接信缓存 reference，不按 cwd/文本/native ID 猜身份，不收养 Legacy writer。无 ref 新建独立；durable identity 发布后按 ref 命中同一标准 binding。
- 保留底层 `createSession` 供 M2 兼容/direct backend 测试；标准 manager 优先使用 typed `createBinding → {session, management}`。生产 Pi 提供独立 management；无管理扩展的旧 fixture fallback 不支持恢复。
- 管理态为 active/recovering/recovery-failed/closing；执行必须 active + validateOwner，管理操作不借 retired session.dispose。backend 通过 `recover(context, committed)` 确认原生保护冻结/破坏性事务已接受；缺历史/围栏等提交前拒绝恢复原管理态，不关终端、不伪造失败投影。提交后由 host 完成暂停、原生 YOLO off 的替换，即使首个或所有发起窗口已失效也不丢弃受管 owner；结果仍按每个 caller 当前资格交付。成功才递增 public generation/安装新 projection，提交后失败保留合法 retry/close 目标（包括已创建但快照失败的 replacement）。不确定 close 失败同样保持管理态，不重新放开执行或 PTY。
- `agent:binding-replaced` 是独立通知，按 oldGeneration 兴趣投递，随后移除旧兴趣；不把跨代变更塞给旧 replica。新代内容需新订阅/快照。A 的本地同步顺序已实现；B 仍须完成网络 outbox flush/最终字节屏障。

### 调用 lease 与 host 安全

`AgentOperationLease` 为单次异步调用上下文，跨 await 到 native RPC、审批 stdin、离线命名/回收的实际落点复验 caller/owner。调用完成后失去资格的写操作返回 delivery-uncertain，不声明未执行。已入队工作归 host 会话，drain/failed 诊断、自动答复、长期 child IO、共享健康/文件校准/快照均显式脱离首 caller lease；每个 caller 只在返回内容时复验自身资格。Stop 接受后由 host 完成 clear→cancel→abort；compaction 写前仍复验 caller，已完成写后的状态/历史发布为 host 工作，不能因首窗口消失毒化健康或丢弃结果。始终保留实际 owner/代际/Native 安全/健康/UI/Stop/queue 门控。

标准任务入口还检查代码声明的 executionProtection。未知保护在 host 拒绝；已知无保护须 host-issued challenge，再由同 principal 显式消费，绑定 public target、实际 native generation、安全指纹和有效期。确认只存内存、不授予 YOLO、不改变后端权限；UI 成功确认后才更新本地标志。oneShotApproval 未知只禁自动审批，不被误当成全部执行门控未知。

### 标准 catalog/pins

`agentCatalogState.ts` 在 Pi 同一个 backend mutation/file lease 内收集 canonical/request/可证明等价引用，rename 不移动 locator；delete 先校验新状态，再停 writer/回收，成功后只清 host 新 local pins/layout。独立 `agent:catalog-changed` / `agent:pins-changed` 使用标准引用与 hostEpoch/revision，不发旧 `{path,name}`。

磁盘删除与 JSON 不宣称事务。清理失败返回 pending + host-issued cleanupId，保留原文并通知实际 deleted；显式 `cleanupDeleted` 只清新状态、不再 trash。UI 记录 pending receipt 并提供明确重试，不重新删除。client 远程布局归自己的 main-bound state；网络通知接入和最终 v3 策略仍属 B/C。

## A3：真实新状态协议与配对准备路径

- `agentBootstrap.ts` / `agentStateApi.ts` / shared `bootstrap.ts`：checking → needs-user-decision/blocked 或 initialized → restoring → ready；主进程绑定 local/paired-host，caller 不传任意 hostId。
- prepare/import 单飞；只显式跳过当前坏源。restore claim/report/complete、autosave lease/version 与主窗口存活期分离；拒绝的陈旧快照丢弃不重放。失败引用用 unavailable item 保留，不能当新会话或被空布局覆盖。
- 同一 userData 组合一个 coordinator；组件 StrictMode、双窗口、remote 最后窗口关闭/重开仍保留 host restore outcomes。已交付但窗口放弃的无 ref 创建标 unavailable/delivery-uncertain，不能自动再开。晚到 claim/report/save 不取得新 lease。
- 新状态仍为既有 v1 schema，仅 backend/profile/cwd/opaque ref 与布局字段；不存草稿、图片、消息、provider、执行路径。
- `agentRemoteMetadata.ts` 用 atomicJson 严格 patch 当前磁盘匹配 host，保留 unknown、旧 layouts 值及缺席状态。forget 配对提交优先，坏/未初始化/新版本新状态只产生 cleanup-skipped，不重置文件或回滚配对删除。
- 真实 `RemoteClientService` 的 **内部 `AgentClientPersistence` 注入端口**承载准备路径：pair/rediscovery/rename/forget 走 metadata helper，读当前数据，迟到连接不能复活已忘记 host；禁止旧 loadLayout/saveLayout。未注入时保留旧生产 GUI/v2 行为，C 统一改用新端口并移除旧窗口布局路由。它不是用户可配置模式/自动 fallback。

## A4：标准 renderer 与终端

- 新 `AgentApp.tsx`、`agentStore.ts`、`components/agent/*` 只消费标准 DTO；复用 AgentSessionReplica/reducer，不导入旧 store/PiState/native IPC。构造纯内存，mount/dispose/remount 有 epoch，StrictMode 不泄漏订阅或重放 restore。
- tab key 含 host/backend/profile/public ID，generation 替换不丢草稿/图片/导航/折叠/滚动。subscribe 在 snapshot 前；断线只读 list/subscribe/snapshot，不 reopen 或重放动作；viewer 历史仅匹配已有 binding。
- shared replica 的 `snapshot()` 保留独立可变拷贝语义，新增冻结只读 `current()` 供 store 结构共享；metadata 不重拷贝历史、不重复扫描展示缓存，transcript/语言 context 按稳定依赖缓存。3 MiB+ 历史连续 50 个 metadata delta 的回归要求内容引用稳定、全历史 clone=0，并验证显式 defensive snapshot 的探针正向控制与独立可变性。
- `agentBootstrapAdapter.ts` 对接真实 leased main 协议，不是 mock-only 状态机；失败保存项/placeholder、skip/dismiss、blocked 设置入口、stale autosave 等均使用同一协议。
- 标准消息/block/tool/file diff/图片、四种询问和通用 form、模型/选项/命令、三种发送/真实 Outbox 编辑、native queue 只读、Stop 一次实际返回、压缩/命名/健康/失败恢复均有独立处理。草稿清理由本次 receipt + draftRevision 决定；/compact 不支持/门控拒绝/带图均保留输入。
- shared 纯词表与本地 error-code/notice 显示支持中英文；不显示 native/provider 错误正文，unknown diagnostics 不落原始 JSON。
- `agentTerminalApi.ts`、shared `terminal.ts`、`agentTerminals.ts` 与标准 panel/dock 按 target/generation/terminal/attachment 管理。同一 owner 才能读写/ACK；恢复开始关闭旧代，不论成功失败均不重绑，旧 token/关闭/回调不作用于 replacement。终端 packet seq 每包 ACK，沿既有 TerminalManager 背压/owned-process 清理。

## 测试与证据层次

```sh
npm run test:agent-preparation
npm run test:agent-launcher
npm run test:pi-invocation-lifecycle
npm run test:agent-bootstrap
npm run test:agent-client-state
npm run test:agent-store
npm run test:agent-gui
npm run test:agent-terminal
SPI_XVFB_BINARY=/path/to/private/Xvfb npm run test:agent-a
```

`test:agent-a` 原 A 包执行 12 个命令；加入本轮 review suite 后固定执行 13 个命令，包含既有 36 命令基线、新增模块/Native lease/状态/renderer/terminal 测试、A1 characterization 和实际 Electron fixture。新建 `.pi/verification/m3-a/<timestamp>-<unique>/`，记录 source manifest、各 suite 日志/哈希、底层基线日志/哈希及独立 GUI completion/artifact 哈希；源文件运行期间变化或缺完成标记均失败。`aPrepared` 与 `m3Ready` 分开，后者始终 false，不据此启动 B/C 或发布。

- A2 manager/API/state 与 launcher 用 synthetic runtime 证明契约，不冒充实际 Pi。
- state/import/metadata/client tests 使用真实模块与临时磁盘，client 使用真实 Noise/TCP loopback；不覆盖真实 Dev Tunnels 或跨进程 CAS。
- store/组件测试包含真实 shared replica/manager/Outbox 和 main state bridge，但组件 SSR 本身不算实际 GUI。
- 实际 GUI smoke 使用 private-display Electron、真实 prepared workspace/API/state/preload 与合成 backend；验证 StrictMode、bootstrap、选目录、新建/保存、发送、队列编辑/交付、表单、中英切换、binding 恢复/草稿保留、真实 PTY printf 往返。它不是正式生产 App/v3/Pi 模型/安装包验收。
- 额外隔离复验 Pi 1.7 与当前选择的真实上下文/单 writer/v2 隔离矩阵：保留原 54 项，另增缺历史早期拒绝与 public recover/health/close 两项 successor checks（含实际旧 writer 终止边界的 A 关闭/B 加入恢复），分别记录 56 项及 modelCalls=0。后续 M3 G11 完整实际 GUI/包/平台门禁仍不能由本包自动推导。

执行结果以本次最终联合报告及提交关联为准。预跑失败与修复记录在新的 `.pi/verification/m3-a-work/`、`agent-gui/` 等目录，不覆盖 M2 历史证据。main、真实用户配置/Pi 选择/安装和用户 AGENTS.md 不修改；只在 A 包门禁通过后按授权创建一个实现 commit。
