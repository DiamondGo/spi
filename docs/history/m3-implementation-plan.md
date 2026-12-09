# M3 实施计划：标准 GUI / 新持久层 / 远程 v3 整体切换

状态：**A `a4aa901`、B `4cd0334` 均已经用户评审通过。**C 第 7 步整体接线已提交为 `524d785`；其评审的 3 个 P1 与 3 个 P2 已修并提交为 `d4cc81a`，随后的 4 项不阻塞打磨已提交为 `10555fa`。**第 8 步正式双 GUI/真实 Pi/分发技术回归已完成；M3 已获用户验收。**技术收口初版 `38f56de` 的非阻塞评审项已修正、通过定向/联合回归，并按用户明确授权 amend 为 `a1c6fde`。评审轮结果见验证记录第 5 节；随后第 9 步的文档同步与接口/证据审计已完成并按用户明确授权独立提交，生产/测试代码基准仍为 `a1c6fde`；独立文档提交不构成发起或取得用户 M3 接受。接口完整清单、正反测试与当前源/产物关联见 [Step 9 审计](m3-interface-audit.md)，不把历史测试绿灯当作本轮重跑结果。历史证据见 [Step 8 验证记录](m3-step8-verification.md)，历史过程见 [C 停电交接](m3-c-handoff.md)、`docs/multi-agent-backends.md` 第 34–35.2 节及下方操作记录。

- A 包初版 `cca56e4` 经 4P1/4P2 与 P3 评审修复、独立门禁及两次明确授权 amend 后为 `a4aa901`，见 [A 包评审修复](m3-a-review.md)。用户随后明确“评审通过，进行下一步”，据此推进 B 包；不视为 M3 验收、C 激活、合 main、推送或发布授权。
- M2 已由用户验收关闭，源码验收基线 `fd90ee876f3da124ae9ba49466ccf660732e66a7`。
- M2 收尾文档已按此前授权独立提交：`7062ec631e314e2ce73b5d2dba68892df07e75f2`。
- 工作分支 `refactor/multi-agent-backends`；main 保持 `7adc29f725840390097679a32679c2aedbcf4541`。
- M3 评审计划已按授权 amend 为 `21389cf`（替代初版 `9e6689a`）；用户随后批准完整 A 包（含 A1）单一实现提交，并在本轮评审修复后授权 amend 该实现提交，不改写计划提交。A 轮授权原不含 B/C；后续 A 评审通过后本轮推进 B，B 独立联合门禁完成后用户明确授权独立提交 B。其它 commit/amend、C 激活、合 main、推送或发布仍需另行明确授权。
- B 已按授权独立提交 `4cd0334`；用户随后评审通过并要求下一步，开始 C 源码整体切换。本次停电要求立即中断，仅记录进度，没有新的 C commit/amend、合 main、推送、发布或真实配置迁移授权。
- 用户原有未跟踪 `AGENTS.md` 不改、不暂存。真实 HOME/Pi/配置/配对/安装不改。
- 本文件是第 7 阶段的跟踪实施计划，覆盖原总清单 7.1–7.8；继承的架构、安全及 M2 验收边界见 [多 Agent 后端文档](../multi-agent-backends.md)。本文件包含完整步骤与退出标准，不依赖本地忽略的计划文件。

## 目标、交付与范围

完成原总清单 **7.1–7.8（M3）**：同一正式 renderer/preload/main 使用标准 Agent DTO、新 store 和 `spi-agent-state.json`；本地和 v3 远程能完整使用 Pi，交互/队列/能力/健康/恢复不回退，host 默认拒绝未知远程调用和事件。

只 Pi 是生产后端。非 Pi、多 profile、不透明 ID、表单及无保护形状只在 `scripts/fixtures` 宿主验证；不增加生产 fixture 开关、任意代码/命令模板、模型供应商/密钥/路由管理。不接管运行中的 TUI/IDE。

**切换单位是整个 M3。** 以下 A/B/C 是内部实现和评审包，不是可独立激活/发布的三个迁移阶段。准备期新模块不接旧生产入口，新 API 保持 local-only，新文件不被旧 GUI 自动写入；最后在同一个连贯变更组切 GUI、IPC、持久层、host/client/v3。没有运行时新旧 GUI feature flag，没有 v3 失败后自动降回 v2。内部提交仍逐次等待用户明确授权。

## 源码核查结论与固定设计选择

1. 当前 `App.tsx/store.ts` 解析 PiState/原生事件，`resyncSessions()` 会在失败后 reopen；M3 必须替换，不能仅给旧 store 改名或把标准 DTO 转回 Pi DTO。
2. `AgentSessionReplica`、标准 reducer、owner projection/游标和真实 Outbox 已存在，应复用；renderer 不复制任务/交互/执行准入状态机。
3. 当前标准 API 缺 health/recover、live rename、pins 和启动初始化/布局桥；backends 没有 availability，open 总分配新 ID，无法妥善复用已开的标准文件。先补这些保存旧功能所需的契约，不让新 renderer 回退调用旧 Pi 写接口。
4. `AgentManagedOperations` 是内部兼容端口，health/recover 回执为 opaque/unknown，不能直接穿透为新 IPC。恢复不是普通 `withSession` 写：成功需要替换 binding/generation，失败要保留可重试管理目标。
5. 新状态 store/importer 已实现但未接生产；所有新布局/pins 写与首次 writer 恢复前，必须完成显式初始化协调和恢复阶段。旧两文件的 layout/pinned/layouts 不再由新版写。
6. 当前 remote protocol=2，handler 默认 remote:true；host 主要特判 pi:event、client 有频道白名单。M3 建立完整调用/事件策略后逐项开 v3，不整体放开 agent:*。
7. 远程 caller.owner 当前按 device，标准订阅按 owner+session，两个同设备连接会冲突。M3 分离 connection 身份/角色版本与 device 终端所有权。
8. Pi 1.7/1.8 的 native completion、文件 owner fence、claims、single writer、外部 MJS 与 preload 清理属于已验收底座，M3 不重新实现或绕开它们。

## 内部工作包及顺序

| 包 | 实施步骤 | 对应原任务 | 生产激活边界 |
|---|---|---|---|
| A：标准契约、初始化、store/视图 | 1–4 | 7.1–7.3 的准备 | 新模块/测试接线；旧生产 GUI/v2 保持 M2 行为 |
| B：v3 授权与事件链 | 5–6 | 7.4–7.7 的准备 | 独立真实 loopback 宿主验证；生产仍不开半套 v3 |
| C：整体接线与 M3 验收 | 7–9 | 7.1 整体切换、7.8 | 一起切正式入口/新写路径/v3，再完成全量验证 |

### 1. 固化功能/权限/测试映射与失败基线

实施交付：[A1 功能/权限/测试映射与反例](m3-feature-test-mapping.md)、`scripts/fixtures/m3-migration-matrix.json`、`test:m3-mapping` / `test:m3-baseline`。实际执行与源码/日志哈希在每次新建的 `.pi/verification/m3-step1/` 报告中；第 1 步通过不代表 M3 联合验收。

- 建立从旧 App、InputBar、ChatView、PendingMessages、SessionActions、Health/Recovery、历史/pins、Terminal、RemoteSettings 到标准接口/组件/测试的逐项表。
- 记录并覆盖：新建/已开复用、目录/近期/置顶、标题/命名/回收、图片/复制/Markdown/Diff、草稿/附件/导航/折叠/滚动、三种发送语义、Outbox 编辑 revision、原生只读队列、Stop 一次性实际退回内容、四种 Pi 询问、通用表单、模型/选项/上下文、手动/自动压缩、健康/恢复、窗口/终端/退出及中英显示。
- 记录 M2 已接受的证据边界和反例；新建 M3 报告目录，不改原 BLOCKED/补修/用户验收记录。
- 先补初始化前自动保存、重连自动 reopen、同设备双连接、角色丢失后的迟到写、未知 host 事件、晚到 ready/并发 claim 等反例。
- Gate：适用的既有基线通过，反例失败位置明确；不能将全空 mock 或 client 丢弃事件当作 host 隔离证明。

### 2. 补标准接口与 owner/调用租约（先保持 remote:false）

主要落点：`src/shared/agent/{api,types,events}.ts`、`main/agents/{agentBackend,agentManager,agentApi,agentApiCodec}.ts`、Pi adapter/compat、preload。

#### 2.1 独立装配、动态 launcher 与退出计数（P1-1）

- Core 在显式 start/composition 阶段独立创建 AgentManager，无条件静态注册 PiAgentBackend；`agent:backends`、bootstrap、设置等不再通过 `await getManager() → findPi()` 才取得 manager。模块 import 和构造仍不做发现/配置 I/O；缺 Pi 不等于缺 registry。
- PiAgentBackend/PiManager 持有动态 launcher 解析器，不保存构造时 options.piPath 作为未来启动选择。每次显式 detect/createSession 按需解析同一选择快照中的最新 piPath/nodePath/资源及 selectionRevision；缺入口/Node/资源返回 unavailable，不能阻断注册或整个 App。spawn 前复验选择 revision，变更时只可重做未产生副作用的解析或拒绝，不用过时组合启动。
- 已有 writer 保留其启动参数，修改 Pi/Node 路径不重启、不重新归属；下一次 detect/createSession 生效。标准 availability 仅受控状态/reason，不泄漏 executable 路径或探测错误正文。
- QuitController 改读 manager 的本机 ownedSessionCount 与 pendingMessageCount：计数覆盖 opening/recovering/recovery-failed 保留 owner，兼容期原生 owner 与标准 projection 不重复计算；不依赖旧 facade?.size，也不因计数触发 Pi 发现/启动。远程 host 上的只读标签不算本机 writer。确认/更新重启文案改为 Agent 会话/终端，保留未交付消息与远程设备提示。

#### 2.2 open-or-attach 与共享创建的等待者（P2-2）

- `open` 为 **host-owned open-or-attach**：同 backend/profile/所属后端规范引用返回已开的标准 binding；跨窗口并发按该引用单飞。别名与活动文件归属由 backend 权威/租约判定，不按 cwd/文本/原生 ID 猜身份。无 reference 新建同 cwd 仍独立；已有 exited 标准 owner 仅激活其故障标签，不自动重启，不收养 Legacy writer。
- 单飞记录明确区分「已有 binding 的 attach」与「本 flight 创建的 owner」，并跟踪每个 caller 的等待者/授权 lease。A 取消或断开只移除 A，不能在 await 返回时无条件 closeSession；B 仍有效或已有合法附着者时，writer 保留。已有 binding 永不因某个等待者失效被回滚。
- 全部等待者失效且尚未启动时取消创建；已启动时，仅在证明是本 flight 创建、尚无其它合法等待/附着/使用者时由 host 单次关闭并等待清理。不能关闭被其它窗口接走的 owner；不确定清理仍受 M2 single-writer 围栏保护。该规则替换当前 agentApi.open 的 caller 失效即 closeSession。
- 新会话落盘取得 durable reference 后，在 owner publication 中更新 live-reference 索引；另一窗口按该 reference/别名 open 命中同一 binding，无第二 writer。

#### 2.3 执行句柄与管理句柄分离（P1-4）

- 增加标准 typed health-check、recover、live-rename；health 与恢复各自独立准入，live rename 无需 durable reference，手动改名与 AI suggestName 分开。public API 不穿透 opaque 管理回执。
- `ProjectedSession` 明确保存 mode=`active | recovering | recovery-failed | closing`、当前 public binding、可选 active session、独立 backend management handle/lease。`executionTarget` 要求 active + validateOwner；`managementTarget` 仅验证 host/public generation、管理 owner/事务与调用资格，不能以 retired/ready=false 直接跳过合法管理。
- backend 级管理契约固定为 checkHealth、recover(nextContext)、close；create/recover 返回 typed `{session, management}`。management 在 active session 退役/失败 replacement 仍保留时继续拥有可验证的当前原生管理槽，禁止通用层解析 Pi 回执或盲目用旧 session.dispose() 关闭新 writer。公共管理状态/允许动作由 host projection 明确给出，不由 GUI 猜 ready。

| ProjectedSession.mode | 执行/答复 | checkHealth | recover | close |
|---|---|---|---|---|
| active | 各自 gate + active validateOwner | 按需检查 | 独占事务且符合恢复准入 | management.close |
| recovering | 拒绝 | 只返回当前恢复状态，不探测 outgoing owner | 合并同一事务 Promise | conflict；shutdown 另走完整清理 |
| recovery-failed | 拒绝 | 管理句柄只读检查，不自动变 active | 可重试同一受管 owner | 必须清理失败/退出后保留的真实 owner |
| closing | 拒绝 | 仅当前关闭状态 | conflict | 单飞合并，不再创建清理任务 |

- 恢复前同步封闭旧写/答复/交付，并按 2.4 关闭旧代终端；Pi 复用既有独占恢复协调器，等旧 writer 退出/尾流排空，再绑定真实恢复文件。缺历史拒绝不新建；YOLO 关、Outbox 暂停，draft/images 保留。
- 成功才原子安装新 `{session, management}` 并递增 public generation、返回新 binding；旧目标不能写/关新 owner。失败为 recovery-failed，不发 binding-replaced、不伪造健康代际；旧 public generation 仅保留作 check/retry/close 管理目标，active 执行不可用。close 必须经 management 关闭该次失败/退出后保留的实际 owner，不能因旧 session.retired 返回空成功；成功才移除 entry/发 closed，失败保留可重试状态。

#### 2.4 独立 binding-replaced 频道与屏障（P1-4、P2-1）

- 选定 **独立 `agent:binding-replaced`**，不是跨代塞进旧 `agent:event`。payload 固定为 `{agentBackendId, profileId, sessionId, oldGeneration, binding: AgentSessionBinding}`；验证新 binding 身份相同且 generation 增加，不含历史/回答。REMOTE_EVENT_POLICY 按 `(sessionId, oldGeneration)` 的原合法兴趣路由。
- 顺序固定：冻结旧执行并关闭旧代终端 → 等旧 writer/尾流结束 → 在未公开的新 projection 中准备新 binding → 进入同步发布临界段：flush 各合法 peer 的旧 target 槽/尾事件，原子切换 manager binding，再用为该次替换保留的旧-scope 投递 lease 将 binding-replaced 作为有序屏障入 sender 流，最后清旧订阅/兴趣。新 projection 在此之前不公开；临界段不 await 业务动作。屏障仍在最终写入前重验连接/权限，不能因自身清旧兴趣被丢；已撤销/失权 peer 直接丢弃，不拖住恢复结果。recover 回执返回该次已提交的新 binding，不走普通 withSession 的旧 owner 后验。
- 新 generation 的内容不沿旧订阅发送。客户端独立监听该频道，先使旧 replica/快照 lease 失效，保留 UI state，再按新 binding subscribe → snapshot；不把跨代事件直接喂给旧 replica，不自动 reopen。恢复失败无屏障；最终 close 仍先 flush/发同代终态再清兴趣。

#### 2.5 catalog/pins 标准语义与联动（P1-2）

- 标准 `agent:catalog-changed` 为严格判别 DTO：共同 `{hostEpoch,revision}`；renamed 必带 `{kind:'renamed',reference,displayName,affectedReferences?}`；deleted 必带 `{kind:'deleted',reference,affectedReferences,cleanup:'complete'|'pending'}`；invalidated 带 `{kind:'invalidated',agentBackendId,profileId?}`。所有引用是 AgentPersistentReference，无 top-level path。`agent:pins-changed` 仅携 hostEpoch/revision 与可选 backend/profile 失效范围，不广播全量 pins。hostEpoch 由 v3 hello/本地 bootstrap 给出，跨重启不误比旧 revision。
- 两者本地送所有合法窗口，远程仅给有对应 catalog/pins 读权限的 ready peer，纳入 REMOTE_EVENT_POLICY 和 codec。renderer 只按 opaque reference/owner 返回的别名等价结果刷新，不再消费 `{path,name}`；旧 `sessions:changed` 留兼容本地路径，不进入标准 GUI/v3。
- 标准 historyRename/historyDelete 均由 host 先验证新 state 已初始化/可读/支持版本；已知 state-unavailable 时返回受控 unavailable，文件/名称/writer 均不动（与第 3 步设置级 remote:forget 例外区分）。rename 是所属 backend 的显示名修改而非通用“移动 locator”；canonical reference 不变，不删 pins。提交成功才发 renamed（含 canonical/相关请求引用及 displayName），活动 snapshot/displayName 同步，其它窗口刷新目录/置顶显示。AI suggestName 不触发 rename 事件；rename 无须仅为标签改写布局文件。
- delete 由 host 协调，破坏性动作前先校验新 state 已初始化/可读/支持版本，并在所属 backend mutation lease 内解析目标及 host local.pinned/local.layout 中可证明等价的别名集合；新 state 已知不可用则在停止 writer/回收前拒绝，旧两文件保持原文。未知/无效的其它引用保留，不凭字符串猜路径。
- writer 先停止，回收确认后以原子读改写移除 host 新 state 的匹配 local.pinned 和 local.layout 条目，不碰 host.remote 或旧两文件。成功发 catalog deleted，并在 pins 实际变化时发 pins-changed。client 的 remote[hostId].layout 由 client 本地 main 按该 host 通知与已解析引用映射处理，host 不写 client 文件；离线/无法证明等价项保留为不可用，不能缺引用时新建。
- 文件回收与 JSON 不宣称跨文件事务。若回收已完成而清理时新 state 变坏/I/O 失败，返回标准已提交删除 receipt（cleanup-pending 警告），仍发 deleted 使各视图失效；保留 state 原文，不返回“未执行”假象，不自动重试回收。显式重试快捷引用清理只写新状态、不再动历史文件。client 状态不可用同样保留原文并提示，不能反向恢复 host 文件。
- pins get/toggle 仅用标准持久引用；无 durable ref 不编造 locator，成功 toggle 才发 pins-changed。

#### 2.6 调用 lease、后台交付与确认（P2-4）

- `AgentOperationLease` 只保护单次调用从 handler 跨 await 到真实立即写/答复或 submit 入队提交点，含 owner/generation/当前 caller 资格；不是只在 RPC 返回后检查，不写全局“当前 caller”。兼容端口保持原 promise/回执身份。
- 已接受的 MessageQueue 项归 host 会话，不存原 submitter 的 connection lease/回调。后续后台 drain 使用**会话级**当前 owner/generation、活本地 UI 或合法 v3 control UI、ready/Stop/健康/安全/Outbox lease 等既有交付门控；不能因原 caller 已断开而把合法队列永久卡住，也不因读者/未授权连接仍在线而放行。无合格 UI 按既有规则暂停/不交付，不自动 Resume；直接 steer/follow-up 的本次立即写仍检查调用 lease。
- 已知无保护 backend 的 host-issued、target/generation/安全指纹绑定临时知情确认仅人工、非持久化；未知安全拒绝，确认不授予 YOLO。生产仍仅 Pi，相关不足形状用 fixture 测。
- Gate：覆盖上述每项的正反例，特别是无 Pi 可用设置、动态路径、Quit 计数、等待者取消/新会话落盘复用、失败 recovery retry/close、屏障顺序、catalog/pins 跨窗/新 state 故障，以及 submit 连接消失后后台队列的正确资格；准备期全部新通道本地限定。

### 3. 接入新状态 bootstrap / importer / 布局与 pins 所有权

主要落点：`main/config/{agentStateStore,legacyAgentImport,legacyGuiConfig}.ts`、`applicationCore/applicationServices`、shared bootstrap DTO、preload、renderer 初始化控制器。

- 新增独立 typed `agent-state:*` / `window.spi.agentState` 本地桥，显式 remote:false。窗口作用域由 main 绑定为 local 或 paired hostId，renderer 不可传任意 hostId 读取/覆盖其它布局。只返回该窗口 scope 的布局/初始化状态/通知，不返回所有 host 配置或凭据。
- bootstrap 状态固定为：checking → needs-user-decision/blocked 或 initialized → restoring → ready。main 每个 userData 协调单飞；组件 remount/双窗口不能重复导入、抢写或重复恢复。
- 首次 main bootstrap 显式调用 importOnce：正常来源导入/备份；无来源记录 no-source。异常来源完整列出，用户明确选择只跳过当前 invalid/unreadable 来源，取消/dismiss 不授权跳过。skip-not-applicable 刷新后重新正常判断，不丢弃恢复的有效来源；失败不记忆/重放用户选择。
- 新文件 invalid/unreadable/unsupported-version/非空无初始化记录时不覆盖、不自动重置/回退双写；保留设置和解释/重试界面（含下述可独立完成的 remote:forget），不挂载会话写 UI/自动恢复 writer/自动保存。初始化及一次恢复完成后才启用 layout/pins 写；被拒或过期的空布局快照直接丢弃，不在稍后补写。
- 按既有 v1 schema 保存 backend/profile/cwd/opaque reference 与现有布局字段，不增加消息、草稿、图片、provider 或 executable 路径持久化。无引用新标签保留明确新建语义；保存引用恢复失败保持不可用项与错误，不能当新会话或被随后空 autosave 删除。
- local pins 存本机新 state；远程窗口的布局存 client 新 state.remote[hostId]，pins 查询/修改的是所连 host 的 local pins。UI 不 realpath/解析 locator，不用 client 同名路径代替 host 解释。
- 后续 checkForChanges/dismiss 接入中文源文案与 i18n，过程关闭不写基线、不合并/重导入。已跳过来源后来缺失继续采用当前 missing/not-imported 语义，本轮不另改提醒策略。
- RemoteClientService 的 pair/connect/rename/forget 直接复用 atomicJson.ts 严格原子读改写当前磁盘配对元数据，保留旧 layouts 的值/缺席状态及未知键，不把启动缓存写回；原本没有 layouts 不补空对象。保留身份/密钥/host IDs，无重配对。
- `remote:forget` 选定**配对清理优先**：校验 paired host、关闭其窗口/连接并原子移除 legacy hosts 元数据；该步失败报错不声称已忘记。提交成功后，仅当新 state 已初始化且可读/可写时删除 remote[hostId]；新 state 损坏/未初始化/新版本/I/O 失败时保留原文，不创建/重置文件，返回 forgotten + 受控 layout-cleanup-skipped 提示，不回滚配对删除、不使用户被坏 state 锁住。遗留 layout 不授予未配对 host 访问或触发自动 open；后续仅显式处理清理，不重放 forget。两文件不宣称事务。
- Gate：导入、来源恢复/变化、跳过、损坏/新版本、并发 bootstrap、StrictMode、部分恢复失败、初始化前写/陈旧 autosave、双 host 布局/本地 pins、pair/forget 不改旧 layouts 摘要/缺席状态、新 state 不可用时仍可忘记配对、清理后状态再次变坏以及新→旧→新往返全部有回归；备份只含已审查迁移数据。

### 4. 实现标准 replica/store 和 Agent GUI（暂不切正式入口）

主要落点：新的 `renderer/src/agentStore.ts`、标准 App/组件与选择器；复用 shared `AgentSessionReplica`/reducer，保留可复用的纯 Markdown/Diff/样式/图标。

- store 分成权威 replica 与窗口 UI state。Tab key 是 host + backend + profile + public runtime ID；generation 属于 binding，不作为丢弃草稿的理由。不同 host/后端同 ID 不冲突；已删除 message/tool 的展示缓存清理，按稳定 ID 渲染，不更新“最后一条”、不按文本去重。
- UI state 保留 draftRevision、图片、发送模式、导航/折叠/滚动、操作中/错误；snapshot/context/恢复替换权威历史时不覆盖这些字段。提交 receipt 只清除该次实际发送且未被用户编辑的 draft/images；不确定交付不自动重试或重发。
- 初始 attach 顺序为受控 binding → subscribe → response-boundary snapshot/缓存事件合并；generation/revision、合法 coalesced previousRevision、metadata companions、overflow/gap/disconnected 用现成 replica。只读 resync，不重放 submit/answer/cancel/队列动作。viewer 点击已打开的历史/置顶行时，先 list（必要时只读 historyResolve）匹配 host 已有 binding，再 attach/subscribe；绝不调用 control-only agent:open，没有活 binding 时显示只读不可打开。
- **删除旧重连 reopen 行为**：重连只握手/list/重新订阅/读 snapshot；host 重启或 binding 消失时保留不可用标签/草稿，显式提示用户重新打开/恢复。初始 controller 布局恢复只执行一次；只读初连、角色晋升、普通重连都不偷偷重复它。
- 统一标准 ChatView/Interaction：Pi 四种询问、通用单/多选/表单/默认/必填/取消/到期/自动结果；敏感回答不日志回显。YOLO 只代答已验证 allow-once，等待反馈与等待审批分开；公开通知保留 level，未知事件只受控诊断，不落 raw JSON。
- 模型/选项/命令使用 opaque keys/IDs，能力和 editable 驱动控件；selected/available/effective YOLO 分开呈现。压缩/恢复/Stop/命名/健康等各自 gate，不以一个 sessionAvailable 替代。未知选项仅展示，缺 Pi 可进设置/远程设置，不阻断整个 App。
- 保留正常 GUI Outbox、可注入的 priority/steer 和显式 native follow-up 的区别；原生已接受队列只读。应用级 `/compact` 快捷操作调用标准 compaction，不变成模型提示；带图、能力不支持或被压缩准入拒绝时保留草稿/图片，只有本次成功且 draftRevision 未改才清理，不丢图。Stop 实际退回内容仅消费本次 receipt 到草稿一次，snapshot/重连不得重复恢复。
- 标准错误只消费白名单 code，在当前窗口本地按中英文展示；model failure、操作错误、transport health、同步故障分开，未知错误安全回落，正常状态不显示故障按钮/重复 banner。实现本地/远程各自语言的展示/切换/消退测试，服务端不传已翻译的原生 error body。
- 新增 `agent-terminal:*` / `window.spi.agentTerminal` typed app 服务，按 `(sessionId,generation) + terminalId + attachmentToken` 管理，cwd 来自 host binding。恢复选定**开始即关闭旧代终端**：在 Native recover 前同步拒绝旧输入/ACK/attach、关闭旧 PTY 并按当前合法 owner 发送 exit（session-recovering）；成功和失败都不重绑旧 terminal 到新代。新代仅显式 open 新 PTY；失败态只允许会话管理重试/关闭。旧关闭完成/ACK 不影响 replacement，保留既有有界 owned-process 清理、隐藏和普通断线重挂语义，不承诺 OS 无法确认的子孙已全部停止。旧 terminal:* 仅兼容，不供新 GUI/v3 绕过 generation。
- 旧 App/store 保留生产入口直至第 7 步；新组件走测试宿主，不能通过生产环境变量/设置选择 fixture 或半套 App。
- Gate：纯 store/reducer 和实际标准 renderer/preload/core 的 fixture GUI，覆盖相同 ID 碰撞、保存引用复用、新建同 cwd、活跃输出/partial/工具、图片/编辑/恢复/Stop、表单与无保护形状、locale、无 Pi 设置、旧数据保护。3 MiB 历史的普通 metadata 成本与空历史同阶，不恢复全 transcript 广播。

### 5. 实现 v3 握手、会话/连接作用域与调用授权（暂不生产开放）

主要落点：`remote/{protocol,hostService,clientService,rpc}.ts`、`api/registry.ts`、`agentApi`、Core remote-window 代理、shared remote DTO。

- v3 明确不兼容 v2，但沿用现有 Noise 身份/配对；错误给升级说明，不抹配对或自动回退。hello 完成前没有调用/事件/兴趣，控制权保持 host FIFO 显式选举。
- host 生成 connection ID 和连接/角色版本；authorization/subscriptions 属于 connection，device ID 仅身份/配对与既有终端 grace 所有权。两个同设备 peer 不能互相 unsubscribe；关闭只清自己，撤销清该 device 的所有 peer/待发数据。
- 终端记录拆为 deviceOwner（本地则 windowOwner）、attachmentConnectionId/attachmentToken、session target。`sendToOwner` 不再按 deviceId fan-out：每条 terminal:event（含 data/exit/error）只投递给匹配 owner、当前 attachment、仍为 control 且 target 有效的 ready 连接；同设备 read-only conn2 不能接收 conn1 输出。角色下降/旧 attachment 立即停止并丢弃其待发数据；同设备新 controller 只有显式 attach、取得新 token/快照后才能接收，device grace 只保留 PTY，不授予输出权限。
- host call-policy 显式枚举每个 invoke/send 的 local-only/read/control、scope 和参数 codec；未知默认拒绝，不改变 ApiRegistry 全局默认而靠前缀开放。AgentSessionTarget 只能指 host 已开放的 live/open binding 和当前 generation，known-scope 与 content subscription 分开。
- `open/list` 的 host-assigned binding 更新 known scope；subscribe 明确建立内容兴趣且有上限；viewer 只使用已有 live/list + read/subscribe，点击已开历史走 read-only attach，不调用 open；open/recover/目录恢复绝不借只读操作启动 writer。独立 agent:binding-replaced 严格遵循 2.4 的旧 target 屏障/移除顺序，新 binding 只给后续读/订阅资格，不沿用旧代内容订阅。
- 请求进入、每个 await 后、实际立即语义写前和出站结果交付前读取当前调用 lease：配对/ready/connection/控制权/owner/generation/scope 必须仍成立。角色下降不是只禁按钮；消息答复、模型/选项、命名/压缩、submit 入队提交与终端单向写都在真实边界复验。已入队的后台交付按 2.6 的会话级门控，不挂原提交连接 lease。
- main 的 remote window 固定绑定单 host，不允许 renderer 选择另一个 host 借权；client 负责添加远程 host 上下文而不信任远端返回的“local”作为本机身份。历史 locator/模型/选项/能力只由 host backend 解释，client 不读本机同名路径、不发现/启动本机 Pi 来服务远程标签。
- M2 localOnlySessions 的旧通道隔离不靠全量清空标记解除：v3 新标准路由按新策略准入，旧 Pi 会话、以历史 path 为目标的会话操作和旧 terminal 兼容通道在 v3 不开放；这不包含下表明确保留的通用 host 目录浏览。v2 即使强发旧方法也不能绕过标准 owner 隔离。
- 连接断开后的已发送写请求结果为 delivery-uncertain/一次性失败，不重放；只读读取可在显式重连 resync 中重做。当前活 UI 事实按 session 和授权连接资格计算；旧 v2/未就绪/未授权 peer 不能恢复执行/代答，UI 丢失仍触发既有不交付/尽力取消规则。
- Gate：真实 Noise/loopback control+viewer、同设备双连接/单一终端接收者、hello 前、伪目标/旧代、viewer 历史点击不 open、角色丢失跨 await/答复/one-way、入队后原 submitter 消失但仍有合法 UI、撤销/换控制、断线无重放、v2/v3 拒绝但配对文件保留，host handler/兴趣计数与实际字节发送都要断言。

#### v3 辅助通道固定归类（P1-3）

| 通道 | 最终处理 |
|---|---|
| `app:home`、`fs:list-dirs`、`fs:list-files` | 保留名称，纳入显式 v3 read allowlist；返回所连 host 的 home/目录/文件补全元数据，沿用参数/边界/上限检查；不能解释 session locator 或启动 writer，不能回退到 client 文件系统 |
| `pi:find`、`pi:set-path`、`node:get-path`、`node:set-path` | 第 7 步显式 `{remote:false}`，不能只靠 caller/UI；远程窗口的 host 设置隐藏/禁用路径编辑，不转发也不偷偷改 client 的 Pi/Node 路径；host 可用性只读标准 backends |
| `agent-state:*`、设置/更新/配对/退出等客户端或机器控制 | local-only；remote-window 只使用已定义 client-local 分支，不能借通用 RPC 代理 |
| `agent-terminal:*` / `terminal:event` | control + target/terminal owner + 当前 attachment connection；恢复按 2.4/第 4 步关旧代，read-only 无终端流/输入/ACK 权利 |
| 旧 `session:*`、旧历史 path 写入口、旧 `terminal:*` | 不在 v3 allowlist；新 GUI 只走标准接口 |


### 6. host 事件白名单与有序 PeerOutbox

- REMOTE_EVENT_POLICY 固定列出：`agent:event`/关闭为 session target 路由；独立 `agent:binding-replaced` 按 oldGeneration 路由并使用 2.4 的屏障；`agent:catalog-changed`、`agent:pins-changed` 为 2.5 的经审查 catalog/pins metadata 路由；`terminal:event` 为当前 control attachment owner-only。旧 `{path,name}` sessions:changed 不进标准 GUI/v3。未知频道默认拒绝，只有限类别/计数诊断，不记 payload/答案。
- host broadcast、sendToOwner、outbox 入队及最终写入都复验 paired/ready/当前路由资格；client 对应白名单为第二防线。终端不按 device 对多个 peer 广播。
- PeerOutbox 采用**每 session target（含 generation）单槽位待发进度**，不是 per-tool map。仅当前槽与下一事件通过 coalesceProgress 才合并；同 session 任何不匹配事件（包括另一 tool 的进度）都先同步 flush 原槽，再将新进度放槽或立即发送新非进度事件。toolA→toolB→toolA 不能隔着合并，previousRevision 链不跳过中间内容。
- 只合并相邻同 owner/generation/tool 的累计 running 快照，automation/synchronization companion、文本、交互/终态/lifecycle 均不合并丢失。关闭、旧代终态、binding-replaced 前先 flush 该 target 的槽并入同一有序 sender 流，再按屏障规则清兴趣；撤销、退订、连接结束或该内容权限失效则直接丢弃，不 flush。跨 session 各有槽/计时但不突破 per-peer 有界队列。
- 保留背压/上限与慢 peer 断开，溢出只读 resync；无无限 transcript cache或写重放。终端沿 attachment/owner 自身 ack/背压，不参与通用进度槽。
- Gate：真实 peer 断言未知/无ID/无兴趣/权限失效零发送；双工具交替、文本/元数据夹插、coalesced游标、close/replaced前flush、退订不flush、旧代屏障只投一次、快慢peer隔离和 snapshot一致性。

### 7. 在一个切换组接线正式入口（完成 A/B 后才执行）

- 同时切 renderer 标准 App/store、preload host-bound API、独立 manager/动态 launcher 装配、新持久化、remote v3/新 Outbox 和事件策略。逐项注册已审查入口 remote:true；显式将 pi:find/pi:set-path/node:get-path/node:set-path 设 remote:false，远程设置不显示可编辑路径。Quit/更新重启计数与文案统一 AgentManager，不残留旧 manager?.size/pendingMessageCount。
- `agent-state:*` 本地 bootstrap/layout/import/notice 不转发；`agent:*` session/catalog/pins 指向窗口所属 host；`agent-terminal:*` 为 control + terminal owner，所有 send 单独审查。viewer 读权限仅明确清单，health-check 因可冻结/校准状态按 control，不当作被动 snapshot。
- `CLIENT_LOCAL_CHANNELS` 与 remote-window 路由按第 5 步通道表区分 client UI/locale、host 目录补全及标准 host 数据；从 RemoteClientService 移除旧 layout 写路径，pair/forget 保留 layouts 值或缺席状态，forget 的配对提交不依赖新 state 可用。标准 catalog/pins 通知接所有合法本地/远程视图，不保留 path 载荷旁路。
- 再次审计生产 renderer 的传递导入，不含 PiState/PiRecord/原生历史解析/Raw JSON fallback。通用层不 import Pi filesystem/launcher；Pi 私有 bridge/token/frame 不进 GUI/v3。
- 旧 LegacyPiFacade 只保留测试/必要本地兼容，旧原生会话 RPC 不成为 v3 后门。未接生产的旧 App/store 留待第 9 阶段统一清理，但生产入口不再导入它们；没有新旧状态双写或运行时 fallback。
- Gate：正式本地/远程走同一新 renderer；初始化前 0 新状态普通写/0 writer自动恢复（设置/忘记配对按明确例外可用）；ready后恢复/保存；host/pin/layout不串；旧gen终端不可跨恢复重绑；标准catalog/pins跨窗刷新；M2 completion/claims/symlink/打包与所有Pi能力回归。

### 8. M3 联合技术验收（7.8，不拆成局部通过）

- 更新并跑完整隔离基线、TS、privacy/build、production graph；M2 local-only 测试按 v3 新权限表演进，保留 v2/旧旁路拒绝与 host 真正零发送断言，不能直接删除门禁。
- 新增计划测试组：`agent-bootstrap`、`agent-store`、`agent-gui`、`agent-v3`、`agent-remote-smoke`（文件可按现有 runner拆分，覆盖不缩减）。强制端到端链：**无Pi启动→可进设置/查backends→配置piPath→不重启可开会话→再次修改piPath/nodePath→新detect/create用新选择、已有writer不重启**，并核对退出计数/未交付文案。
- 另强制：A/B共享open且A断开不关B；无ref新建落盘后B按ref附着同binding；viewer点已开历史仅read attach；historyDelete成功/新state预先坏/提交后清理失败、catalog/pins跨窗/远程通知及旧文件不变；同设备control/read-only终端零串流、recover成功/失败旧代终端均不重绑；recovery-failed仍可管理close；binding屏障和双tool单槽flush；新state故障仍可forget且不补layouts；submit者离线后队列按当前会话UI继续/暂停；compact不支持/拒绝保留draft/images。
- fixture GUI 宿主只从 `scripts/fixtures` 注入内存后端，直接加载正式 applicationCore/服务 chunk/preload/renderer，校验当前哈希，不重编译核心。至少两种非 Pi 身份形状、多 profile/host 冲突、表单、能力变化、无保护确认及退出/慢 peer。
- 真实 Pi 1.7 与实际 launcher 选中版本分别确认，不按旧路径猜版本；每版跑真实 native、54 项 ownership/terminal 围栏矩阵、实际本地/双 Electron v3 GUI 与既有 Pi smoke、路径/方法探针。后台切换、ready-before-terminal、并发/嵌套拒绝和只读恢复不得回退。
- 保留已有 Linux dir 外部两 MJS/ASAR/native PTY/实际 packaged Core 启动回归，防本次接线再破坏分发；不将它扩大成阶段 8、Windows/macOS 实机或完整安装更新证明。
- 所有测试使用临时 HOME/Pi/XDG/AppData、合成记录、loopback provider/Noise 和私有显示；外部模型、真实 Dev Tunnels、用户配置另需授权。逐套完成标记、caller/role/scope 负例、原文件摘要、源码/产物/Pi 图/包资源关联均保存新证据目录。
- 性能门禁对比空/大历史：普通 metadata 字节数/克隆不随历史增长；落后少量 revision 走增量，合法进度合并不误报 gap；慢连接不拖死其它 peer。

### 9. 文档、审计与用户 M3 验收

**当前进度**：文档同步、接口/事件 schema→准入→最终写/发送→正反测试索引及当前代码证据审计（本步前两项）已完成并按用户明确授权独立提交，见 [当前审计](m3-interface-audit.md)（`9103785`）。没有改生产/测试实现；补测不触真实用户配置/外部模型/真实 Dev Tunnels。第三项的 [M3 用户验收包](m3-user-acceptance.md) 已交付，用户于 2026-12-08 UTC 回复「确认，接受」，**M3 用户验收通过**。

- 更新跟踪文档：正式 GUI/新持久层/v3 已切哪些、能力/本地与远程权限表、旧文件不写穿、v2 不兼容但不用重配对、恢复/不确定交付语义、仅 Pi 是生产后端及明确局限。
- 关联每个新增接口/事件到 schema、准入、最终写/发送边界与正反测试；记录准确命令/版本/源与产物 hash/完成标记，不把计划/fixture 或旧绿灯当新证据。
- 技术结果完成后提交用户整体验收。验收通过不授权进入原阶段 8、合入 `main`、推送或发布；任何 commit/amend 仍须单独授权。

## 最终不变项与退出标准

后续总计划阶段 8 的本地 Linux x64 正式产物与安装门槛单独记录在 [M4 Phase 8 验证](m4-phase8-verification.md)，不改写本计划第 8 步的 M3 联合回归证据。

- 初始化/恢复完成前不自动保存；异常 skip 必须显式；旧 layout/pinned/layouts 不写穿，不存 executable/provider/秘密。
- 读/订阅/重连不创建 writer，所有用户写动作不自动重放；原生取消 receipt 一次性，GUI queue/native queue 分离。
- owner/generation/role 与 native terminal 全链路闭环；live UI/Stop/能力/每操作准入不弱化；unknown fail-closed。
- v3 仅明确方法/事件可跨网，未知/无授权 scope 默认拒绝；session 类缺 ID/代际/兴趣在 host 不发，catalog/pins 只按独立 metadata 策略，terminal 只给当前 control attachment owner，关闭/替换屏障顺序正确。
- 单 writer、opaque reference/profile/model ID、Windows logical cwd、别名、缺失保存引用、退出尾流与 packaged MJS 均保留。
- 标准 GUI + 新 store/持久层 + v3 **一起工作并通过第 8 步**，才可申请 M3 用户验收。

## 固定评审契约索引（A/B 准备实现见各交付文档，整体接线/验收仍属 C）

| 评审项 | 固定契约位置 | 强制验证 |
|---|---|---|
| P1-1 装配/动态 launcher/Quit | 2.1、第 7 步 | 无 Pi 配置后不重启可用、再改路径不动旧 writer、退出计数 |
| P1-2 catalog/pins/新 state | 2.5、第 3/6 步 | 标准通知跨窗、删除预检/部分结果、host/client 各清自己的新状态 |
| P1-3 辅助通道/终端 | 第 4/5/7 步及通道表 | host 浏览、路径配置不可远控、同设备双连接零终端串流、恢复不重绑 |
| P1-4 失败管理/代际屏障 | 2.3–2.4 | failed owner retry/close、flush→屏障→清兴趣、旧 replica 不吃跨代 |
| P2-1 单槽位/flush | 第 6 步 | A→B→A 不隔项合并、close/replaced 先flush、退订/撤销只丢弃 |
| P2-2 共享 open/viewer | 2.2、第 4 步 | A失效不关B、首次durable ref复用、viewer只读附着 |
| P2-3 forget/state故障 | 第 3 步 | 配对优先提交、坏新state保留且提示、layouts缺席不补写 |
| P2-4 lease/后台队列/compact | 2.6、第 4/8 步 | 调用失效拒入队，已入队用当前会话资格；compact拒绝不丢草稿 |

## 规划与实施操作记录

- 已完成：M2 收尾（7062ec6）、只读核查/历史归档、M3 评审计划 amend（21389cf），随后取得用户实施批准。
- A 包已完成并由用户评审通过：第 1–4 步，最终提交 `a4aa901`，详见 [A 包准备交付](m3-a-preparation.md)。包含标准管理/调用 lease、共享 open、host consent/catalog/pins、真实 leased bootstrap/配对准备端口、标准 replica/store/视图/终端及 prepared workspace；旧生产 GUI/v2 不切换。
- 联合门禁：`test:agent-a` 记录既有基线、A 包 successor tests、正式 preload/实际 Electron fixture/PTy、源码及日志哈希；另记录 Pi 1.7/当前选择的原生零模型管理/上下文复验，不自动扩为 M3 验收。
- 本轮 B 第 5–6 步准备实现见 [B 包 v3 授权与事件链](m3-b-preparation.md)：同一 Noise/配对生命周期、显式 codec/policy、连接 lease、owner/attachment 终端、替换/关闭屏障、有界单槽 sender 与 prepared client。`test:agent-b` 关联 A13/base36 和真实 v3 Noise/TCP 正反门禁；另复验真实 Pi1.7/当前零模型矩阵。
- B 独立门禁完成后按用户明确授权独立提交为 `4cd0334`，不 amend A，随后用户评审通过。
- C 已进行第 7 步源码整体接线和部分契约/测试演进，曾按用户停电要求中断。首轮 baseline31/36，五项旧契约定向演进后通过；默认 client/store 又有后续修改。详细现场/待办/真实日志见 [C 交接](m3-c-handoff.md)。
- **续做记录（恢复中断点；已提交为 `524d785`）**：先 `npm run build` 消除过期 out，再完整重跑 baseline **36/36 PASS**（报告 `.pi/verification/m3-step1/2026-12-07T00-10-48-813Z-D2DyUR/`），并用 `npm run test:m3-baseline -- --probes-only` 真正执行 11 个 probe（6 satisfied / 5 gap-reproduced，gaps=5 为预期观测），纠正交接第 4 节“probe 通过”的旧说法。
- `scripts/pi-context-ownership.test.cjs` 的真实 v3 successor 已完成：正式 `createAgentRemoteClient`（固定 v3 + 新 persistence 工厂）取代默认 v2 client；`agent-state:get`→`restore-begin/claim/report/complete` 走标准状态桥完成正式初始化；标准 `agent:open`(reference)/`agent:pins`/`agent:pin-toggle`/`agent:history-list` 成为正例；旧 `pins:get`/`sessions:scan*`/`session:*` 在 v3 显式断言为 `invalid-request`；`layout:save`/`pins:toggle` 断言仍被拒绝。保留全部 56 项原生围栏与 modelCalls=0，Pi **1.7.0 与 1.8.0 各 56/0**（`.pi/verification/pi-context-ownership/2026-12-07T00-24-15-198Z/`、`2026-12-07T00-24-30-177Z/`）。
- 过程中发现并修复一个**真实实现缺口**：标准 `agent:history-list` 走 `AgentCatalog.list`，丢掉了 v2 `sessions:scan` 的 host 可见性门控，使 fence 未结束、owner 未证明的私有替换文件提前出现在目录里。`PiAgentBackend.historyVisible` 按文件复验 ownership（owner 存在则要求 `certain` 且非 transition；未认领则要求无 uncertain owner），与旧远程扫描同语义，不做路径猜测。
- 另两处 A 期“生产尚未接线”断言按 C 切换反向演进（保留原保护，只反转方向）：`agent-bootstrap` 现在断言生产图**必须**链接 bootstrap/state bridge 且这两个端口自身仍不含 Electron/Pi/legacy/remote（28 项通过）；`agent-gui` 现在断言正式 `main.tsx` **必须**打包 AgentApp/agentStore 且**零** legacy 模块导入（8 项通过）。
- 联合门禁：`test:agent-a` **13/13 PASS**、`test:agent-b` **PASS**（含 `test:agent-v3`）、`test:agent-catalog` 34、`test:agent-projection` 27、`test:agent-manager` 全部、`test:agent-contract` 17、typecheck 与 `check:privacy`（354 文件）通过。GUI 套件需 `SPI_XVFB_BINARY=/tmp/spi-xvfb/root/usr/bin/Xvfb`，重启后已确认该文件仍在。
- 本轮现场：`.pi/verification/m3-c-resume/`（`source-manifest.txt` 354 项、`agentComposition.ts` 副本、`checkpoint.json`、`logs/`）。`final-worktree.patch` 因本行自身而自指，不记录其哈希；提交后的权威快照是该 commit 本身及其 `--stat`。
- **`524d785` 评审修复（已提交为 `d4cc81a`）**：评审给出 Request Changes，3 P1 + 3 P2 已修，详见 `docs/multi-agent-backends.md` 第 35 节。要点：辅助通道（`app:home`/`fs:list-dirs`/`fs:list-files`）失败现在 reject 受控错误而非 resolved `{ok:false}`（`test:agent-v3` 22→23）；设置页补齐主机端凭据存储检查、生成/取消配对码、设备列表与撤销、配对后真正连接、更新安装/重启，并本地化 `layout-cleanup-skipped`；远程 `catalog deleted` 合并 `event.reference` 且把 `pending` 回执转为 `agent-state:changed`，远程窗口补 `render-process-gone` 释放，`agentStore` 删除 tab 同时 invalidate 终端与 unsubscribe；`RemoteClientService.isPrepared` 使“只有显式注入 protocol 才说 v3”可断言。`catalog.resolve` 经核实**不**加 `historyVisible` 门控（列举与 canonicalize 语义不同，调用方各自复验）。
- **不阻塞打磨（`d4cc81a` 之上，其后已提交为 `10555fa`）**：host 侧恢复对辅助通道的 `decodeAgentReply` 出站校验；`AUXILIARY_HOST_CHANNELS` 显式枚举三个辅助通道（不再用白名单反推，避免把 `pi:set-path` 误判）；设置页回显未过期配对码、非 online 时禁用生成并展示 host error、`ready` 时隐藏安装按钮、pair/connect 分开报错；本地 `pending` 时把转发的 catalog 副本降为 `cleanup:'pending'`。详见第 35.1 节。
- **Step 8 正式双 v3 联合门禁（已提交为 `64cab62`，评审修复与后续小修均 amend 收口于同一门禁提交，最终哈希以 `git log -- scripts/agent-remote-smoke.cjs` 为准，避免自指）**：`scripts/agent-remote-smoke.cjs` + `scripts/fixtures/remoteSmokePiBackend.ts`，`test:agent-remote-smoke` 7/7 PASS，证据 `.pi/verification/agent-remote-smoke/`。首轮评审 P1×2/P2×2 已修：`findPi` 跟随手动选择（`pi:set-path` 前为 null，“无 Pi”是真实状态），fixture 在 `detect()`/`createSession()` 真实调用 `options.resolveLauncher()` 并把每个会话生效的 `{piPath,nodePath}` 记入 `launcher-selections.jsonl`，强制链“无Pi启动→可查backends→配置piPath→不重启开会话→再改选择→新会话用新选择、旧 writer generation 不变”逐段断言；门禁驱动正式 renderer（Settings 对话框存 piPath、目录树 + `.btn-new` 经 AgentStore 开会话并渲染 `.session-tab`），远程 DOM 断言 `[data-host-kind="remote"]`/`[data-remote-access]`/`[data-read-only]`，第二连接为 read-only viewer，`fs:list-dirs` 正反例，远程 Settings 隐藏本机 Pi/Node 编辑器；产物校验补 preload/renderer 哈希与“正式 main/renderer 不含 fixture id”；teardown 经 SIGTERM 触发 `core.dispose()` 并等子进程 exit、断言退出码 0 后才清理工作目录。catalog/pins 跨窗、坏新 state forget、交互表单、无保护确认与退出/未交付文案按第 8 步“文件可按现有 runner 拆分，覆盖不缩减”留在 agent-gui/agent-store/agent-v3。
- **Step 8 历史续跑检查点（2026-12-07；当时尚未收口，已由下述 2026-12-08 最终结果取代）**：`agent-a`/`agent-b`/`agent-v3` 的 `productionCutover` 记录改为 true，仍保留 `m3Ready:false`。`test:agent-b` PASS（`.pi/verification/m3-b/2026-12-07T23-38-02-462Z-SLgJhT/`），关联 A **13/13**（`.pi/verification/m3-a/2026-12-07T23-38-02-596Z-7KhnLy/`）、完整隔离基线 **36/36**（`.pi/verification/multi-agent-baseline/2026-12-07T23-38-02-864Z/`，含 TS/privacy/build/production graph）、v3 **23**（`.pi/verification/agent-v3/2026-12-07T23-39-16-336Z-GQPeNO/`）；标准双 Electron fixture gate 再跑 **7/7**（`.pi/verification/agent-remote-smoke/2026-12-07T23-39-49-728Z/`）。这些是当前代码证据，不等于真实 Pi 双窗口联合验收已完成。
- 本轮真实 GUI 复验发现并修复：不可用恢复占位标签不应抢占同批 live tab 的初始激活；删除已保存 Node 后保留 launcher 的明确错误（标准 API 仍分类错误）；Pi 原生完成事件需映射标准 `interaction-result`，包括未来询问由 YOLO 直接答复、从未发布 pending 的情况。GUI 显示仅含最小元数据的无按钮终态摘要，pending 快照清空不丢自动一次 Allow 审计，不能恢复答复能力或保存用户答案。后端 **63**、GUI **9**、真实 extension-ui **9** 行为断言通过。
- 旧 smoke 的测试契约按正式 M3 演进而非恢复退役生产接口：runtime-env 按目标会话检查 close/list；workspace 用 `normal` 测可编辑 Outbox、独立验证 `steer` 与只读 native `followUp`、按 generation/标准行 key 而非原生路径识别 live tab/目录行，保存结果读取 `agentState.get()`；sidebar 满高计算纳入 backend picker。workspace 全套及 yolo 的布局/审批段通过；**完整 `pi-backend-smoke` 仍未通过**（最近完整 runner `.pi/verification/pi-backend-smoke/2026-12-07T23-35-26-519Z/` 为 3/13，失败保留，不能计为 PASS）。yolo 定向续跑的新卡点是 `scripts/session-dedup-smoke.cjs` 的旧 `data-session-path`/标签总数假设；后续 session-actions/remote 等旧接口用例尚未完成标准契约迁移，不能跳过或以 fixture gate 抵消覆盖。
- 两版真实 Pi 非 GUI 复验均通过：Pi **1.7.0** / launcher 实际选中的 **1.8.0** 各 native **21**、ownership **56**（modelCalls=0）、路径 **17**、方法探针（自动压缩 queued / 手动压缩拒绝，modelCalls=0）。报告依次为 `.pi/verification/pi-backend-native/2026-12-07T23-40-16-858Z/`、`2026-12-07T23-40-45-485Z/`；`.pi/verification/pi-context-ownership/2026-12-07T23-40-28-698Z/`、`2026-12-07T23-40-57-301Z/`；`.pi/verification/pi-session-paths/2026-12-07T23-40-42-210Z/`、`2026-12-07T23-41-10-781Z/`；`.pi/verification/pi-steer-compaction/2026-12-07T23-40-43-511Z/`、`2026-12-07T23-41-12-091Z/`。方法探针不是完整 CLI overflow E2E。
- Linux dir 当前产物重新 `npm run dist` 后，`SPI_XVFB_BINARY=<private-Xvfb> npm run test:distribution` **9/9 PASS**，包含外置两 MJS/ASAR/native PTY/实际 packaged Core。`dist/release/release-manifest.json` SHA-256：`b6a76e56404c53baa5e108d458f87da3fb798b1ede8be222896b336211bf4aa8`；产物 `out/main/piAgentBackend.js` SHA-256：`feec042a277fd3049445af7a23f39fc415777bccbff1046f77e5d3ea9c606cbc`。这是 Linux dir 回归，不是发布/安装更新整体或跨平台验收。
- **Step 8 最终技术回归收口（2026-12-08 UTC）**：上述未完成项已补齐，不再沿用历史部分绿灯。`productionCutover:true`，B/A13/隔离 baseline36/v3-23 全部通过；Pi **1.7.0 与实际 launcher 1.8.0** 各 native21/ownership56/完整 **13/13 真实 Agent GUI/v3**（含多 Electron、真实 Pi/PTY、viewer、断线/撤销）及路径17/方法探针通过；正式 fixture 联合 gate7、当前 Linux dir 分发9 通过。补齐 scoped partial compaction、durable identity、tab/恢复菜单、健康元数据、ready remount/autosave 及 contextUsage 自触发回路等真实缺口；定向回归 store23/projection28/Pi backend64/GUI9。准确命令、覆盖 successor 对照、完成标记与最终源/产物 hash 见 [Step 8 验证记录](m3-step8-verification.md)，汇总 `.pi/verification/m3-step8/2026-12-08-final/`。其后的第 9 步文档/接口边界与证据审计已完成并按用户授权独立提交，见 [当前审计](m3-interface-audit.md)；后续验收状态见上方第 9 步与 [M3 用户验收包](m3-user-acceptance.md)。
