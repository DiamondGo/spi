# M3 Step 8 技术回归收口

日期：2026-12-08（UTC）。范围是实施计划第 8 **步**，不是打包发布第 8 **阶段**。

第 1–4 节记录 `38f56de` 技术收口时的修复与证据，其源码清单和产物摘要只对应该提交；后续非阻塞评审修正及重新运行的门禁单列在第 5 节。当前代码 `a1c6fde` 的 Step 9 证据再关联见第 6 节与 [接口审计](m3-interface-audit.md)。

本轮 productionCutover 标志、Linux dir 分发回归、两版真实 Pi 复验、完整隔离基线均已完成。Step 8 收口时尚未获用户验收；A/B 的历史 `m3Ready:false` 保留。后续第 9 步决定见 [M3 用户验收记录](m3-user-acceptance.md)，不将此处的技术回归扩大为发布、跨平台或真实用户配置迁移。

## 1. 本轮修复

- 标准 `AgentStore`：恢复/关闭会话时优先激活 live binding，不让不可用保存项抢焦点；全不可用布局仍有 active tab。
- ready 后新建的会话不在原 bootstrap restore-items 中。新 renderer 首次 mount 现在按**当前保存 reference**只读 list/attach；不 open、不按 cwd 猜身份、不在 reconnect/角色晋升时重复恢复。附着未完成或读取失败时阻止空 autosave，缺失引用保留不可用标签。
- `contextUsage` 响应会发布 state，旧 store 对每个 idle state 再查询，形成自触发 RPC 回路。现在只在实际执行/压缩/模型变化时刷新，并按 tab/generation 单飞；晚到纯用量 state 不再触发下一次查询。
- disconnected 时继续发布/应用连续的小型健康元数据，使 unresponsive→exited/healthy 可见；generation/revision 检查、content 屏障、YOLO ineffective 与 resync-required 保留。healthy 活动只唤醒只读 snapshot，不能重放用户操作或自行宣称已同步。
- Pi 同路径首次落盘时发一次 identity 确认，不要求 UI 主动 snapshot 才获得 durable reference。弱引用通知标记不参与文件所有权或锁判断；普通健康/rename sync 不追加确认事件，不复制完整历史。
- Pi 审批完成映射为标准 `interaction-result`，包括未来 YOLO 询问在 native arbiter 中直接答复、从未发布 pending 的情形。GUI 保留仅有最小元数据的无按钮摘要，不保存答案、不恢复已结束询问的答复能力。
- tab 右键接入既有标准操作；右键恢复与 banner 共用 Cancel 默认焦点、可取消/可重试的确认 modal，不再直接 recover。
- scoped partial compaction 可以请求；unknown、unsupported、无 scope 的 partial 仍拒绝，主进程照常检查准确 scope 和最终准入。
- 补齐标准本机更新详情、架构/位置/进度/错误、unsupported 禁止安装、ready 只允许重启及标题栏提示；远程不获得本机更新 port。恢复配对码 1–1440 小时选择、pending 不静默替换、已用/过期清除与显式取消。
- 保留移除已保存 Node 时明确的本地 launcher 错误；标准 API 仍返回白名单分类错误。

## 2. 既有 smoke 的 successor 覆盖（不是删除或跳过）

完整 runner 仍执行原来的 13 套，正式 renderer/core/preload、真实 Pi、隔离 loopback model 与私有 Xvfb 均不替换为 fixture。所有套件必须成功退出；报告还检查源码及产物运行期间未变。

| 测试 | 新契约与保留覆盖 |
|---|---|
| runtime-env | 标准 open/close/list 按目标判断，允许正式 launch-drain 的独立会话；稀疏 PATH、手动 Node、删除 Node、重启仍测 |
| workspace-ui | `normal` 可编辑 Outbox；独立验证 steer 与只读 native followUp；编辑/附件/取消/折叠/自动交付、主题/尺寸/终端/重启不缩减；保存读 agentState，行用 opaque key |
| extension-ui / yolo | 工具审批/普通反馈类型、已显示及未来的自动一次 Allow、persistent/bypass 不误选、未知选项手动、原生直接 Block、Stop、YOLO 隔离/重启、sidebar 布局 |
| session-dedup（yolo 子组） | 活 tab 与 unavailable 占位分开计数；目录/近期重复点击、草稿/输出/模式保留、标准并发 open(reference)、legacy path alias 复用 |
| session-actions | canonical alias + 标准 pins，旧配置字节不变；live/offline rename、两种真实命名 API/错误无泄漏无重试、预览不改聊天、确认 trash/PTY 清理、窗口几何 |
| session-health / session-recovery | 真实信号和 fixture 自退出、无后台 health 轮询、超时暂停、鲜活 RPC 清警告、六主题/语言确认、Cancel/Escape 无副作用、成功/失败重试/旧 writer 排空 |
| context-usage | 空历史安全失败、真实用量/tooltip、单飞默认 compact、字面自定义指令、草稿保留、摘要/未知用量、主题/窄窗 |
| question-navigation | 真实长 transcript、多轮上/下跳、首条 padding 对齐、stream 不抢滚动、折叠/窗口变化/切 tab |
| terminal | generation/attachment-token 正式 API；真实交互 shell/TTY、键盘/ANSI/剪贴板、Ctrl+C、stty 尺寸、流控/有界历史、含空格 cwd、双 tab 隔离、旧 close 无效、退出子进程清理 |
| remote | 实际多 Electron + 真实 host Pi + **v3**；配对 TTL/回显/取消、正式 GUI 发送与 durable autosave/reload、标准本地创建 owner 读/订阅、旧 native/v2/layout-write 旁路与 stale gen 拒绝、remote PTY、viewer 只读/零新 writer/零终端串流、drop resync/终端续挂、off/on、撤销/晋升、堆上限与各页零 renderer error |
| settings / app-updates | 六主题/中英/尺寸/对比度/草稿/退出设置持久化；本地更新状态/离线重试/校验失败/unsupported/安装 ready；不实际更新测试实例 |

remote 的旧 controlling-v2/local-only 正例按正式 v3 权限表演进为标准读/订阅正例与 legacy 旁路负例，不能恢复旧 RPC 后门。方法级/Noise 权限、同设备双连接 terminal 与慢 peer 等更细反例仍由 A/B、agent-terminal、agent-v3 与正式 fixture 联合门禁覆盖。

两项测试时序修正：native 的新失败任务必须等**新 task ID** settled，不能命中前轮迟到 settled；多 Electron 时仅在私有显示中 bring-to-front 后检查 xterm 绘制，防背景帧暂停被误判为丢流。native 合并 conflict 保护和终端 owner/token 规则未放宽。排查中的临时日志已移除。

## 3. 最终结果与报告

汇总及最终 source manifest：`.pi/verification/m3-step8/2026-12-08-final/`。报告在本机保留，不把测试 profile/配对码/终端历史提交仓库。本文和报告索引在测试后补写；当时的汇总机械核对所有测试/生产代码与 `38f56de` 提交时的工作区一致，并独立记录文档清单，避免自指 hash；不将其产物 hash 当作后续修正的当前产物。

| 门禁 | 结果 | 最终报告（`.pi/verification/` 下） |
|---|---:|---|
| B → A → baseline / v3 | PASS；A 13/13、baseline 36/36、v3 23 | `m3-b/2026-12-08T00-47-57-934Z-y9Kn1k/`；A `m3-a/2026-12-08T00-47-58-078Z-vJpsXi/`；baseline `multi-agent-baseline/2026-12-08T00-47-58-369Z/`；v3 `agent-v3/2026-12-08T00-49-15-188Z-RaSasc/` |
| Pi 1.7 native / ownership | 21 / 56，ownership modelCalls=0 | `pi-backend-native/2026-12-08T00-44-33-738Z/`；`pi-context-ownership/2026-12-08T00-44-45-853Z/` |
| Pi 1.7 完整 GUI/v3 | **13/13** | `pi-backend-smoke/2026-12-08T00-44-59-306Z/` |
| launcher 选中 Pi 1.8 native / ownership | 21 / 56，ownership modelCalls=0 | `pi-backend-native/2026-12-08T00-42-09-233Z/`；`pi-context-ownership/2026-12-08T00-42-21-325Z/` |
| launcher 选中 Pi 1.8 完整 GUI/v3 | **13/13** | `pi-backend-smoke/2026-12-08T00-42-34-793Z/` |
| 两版路径 | 各 17，modelCalls=0 | `pi-session-paths/2026-12-08T00-35-30-412Z/`、`2026-12-08T00-35-59-772Z/` |
| 两版方法探针 | auto queued / manual rejected，modelCalls=0 | `pi-steer-compaction/2026-12-08T00-35-31-760Z/`、`2026-12-08T00-36-01-103Z/` |
| 正式双 v3 fixture GUI/launcher | 7/7，modelCalls=0 | `agent-remote-smoke/2026-12-08T00-49-45-560Z/` |
| Linux dir 当前包 | 9/9 | 汇总目录 `distribution.log`；原始隔离结果 `/tmp/spi-distribution-test-2XYGPD` |

baseline 包含 TS、privacy/build、production graph、M2 回归；A 新单元数为 store 23、GUI 9，标准 projection 28、Pi backend/conversion 64。普通 3 MiB 历史 metadata 仍为零 whole-history clones。各 gate 的旧阶段标签仅历史元数据，不是 M3 整体验收结论。

### 复现命令

```sh
export SPI_XVFB_BINARY=<private-Xvfb>
npm run test:agent-b
# 对 Pi 1.7 launcher 与实际选中的 launcher 各执行一次：
SPI_TEST_PI_PATH=<selected-launcher> npm run test:pi-backend-smoke
SPI_TEST_PI_PATH=<selected-launcher> npm run probe:pi-session-paths
npm run probe:pi-steer-compaction -- --launcher <selected-launcher> --node <selected-node>
npm run test:agent-remote-smoke
npm run dist
npm run test:distribution
npm run typecheck
npm run check:privacy
git diff --check
```

### 最终产物关联（SHA-256）

- `out/main/applicationCore.js`：`f5ccd48fc9a8ef2f4ddd5e70d23c47711f9325ccd72fe756c5eb86b7d7db3758`
- `out/main/piAgentBackend.js`：`6b311e0e6ae6483c877bbe362e045add5304914992f7e8d6e5fc78b47e837fd3`
- `out/main/applicationCore.dependencies.json`：`ff5b81bc8c63e81064dbbe6a67030e2f5963e7830aed7e31a0aabb96d6e5d5f8`
- `out/preload/index.cjs`：`05768f0bce9c5ea039551783d899d8c5004467ef854821952f00c2c53691774a`
- `out/renderer/assets/index-BD4mmkpG.js`：`f0346e62c8f95913f35e1563aa3bd09e8631473973be6c79c7c79c3589b164cd`
- `dist/release/release-manifest.json`：`c5c6d24536f60eaa0e7b2c7ddeac48a4257ffb8618cde00e3d3d18358070ae89`
- Linux archive：`755545721c00109e55a5751b3d3c2ee7fe6089e2d2965bb05074fbec22f72b9a`；ASAR：`c06f168bdd1439e026040eb96dde7db0b321e499914f2d0d1ea07383c3fbf520`。manifest 内部的 installer/hash 关联由分发回归校验。

## 4. 边界

- GUI/native 的模型请求仅打本机确定性 loopback provider；真实 provider、Dev Tunnels、用户 HOME/Pi 配置没有作为测试输入。
- 方法探针使用实际安装模块/CLI 图和合成 run/controller，不是完整 CLI overflow-compaction E2E。
- Linux dir 分发回归不扩为 Windows/macOS、完整发布/安装更新验收；无发布、无推送、无合 main。
- 较早失败报告保留用于排查，但不当作最终绿灯。`productionCutover:true` 只描述生产接线；M3 仍待第 9 步审计及用户接受。

## 5. `38f56de` 非阻塞评审修正（按用户授权 amend 收口）

- **P2 ready-layout 生命周期**：dispose 清除 `readyLayoutAttaching`；当前 mount 的读取异常/未完成恢复 `initialBootstrapHandled:false`，可显式重试，但读全前仍禁止空 autosave。await 后和 finally 都按 mount epoch 检查，旧任务成功/拒绝不能修改新 mount 的屏障或恢复决策。
- **P2 同步原因升级**：disconnected/conflict metadata 只在 apply 意外回到 ready 时恢复原屏障；`history-changed`/`overflow`/`malformed` 原因升级予以保留。
- **P2 审批性能**：owner `SessionProjection.apply` 对 `interaction-result`/`diagnostic` 直接早退，不再为非内容事件重建 messages/tools Map；事件发布及 malformed 诊断的失同步处理不变。
- **Nit 文案/文档**：查看配对码失败改为“无法获取配对码。”并补英文翻译；实施计划顶部和历史打磨条目同步为已提交 `10555fa`，并区分 Step 8 技术收口与未获用户接受的 M3。
- 新增回归覆盖两个 await 位置的 reject→重试、dispose 后 blocked/read-only 重挂、旧 epoch 成功/失败不影响新 epoch；同步原因本体与 companion 的 16 个组合；3 MiB 历史审批结果/诊断零 transcript `.map()` 扫描，以及获取/生成配对码错误文案区分。

本轮重新执行：store **26**、projection **30**、GUI **9**、TS；B → A **13/13** → 完整隔离 baseline **36/36** 与 v3 **23**；正式双 Electron fixture gate **7/7**（modelCalls=0）。门禁运行期间源码未变。

- B：`.pi/verification/m3-b/2026-12-08T01-58-32-367Z-v8MdxI/`
- A：`.pi/verification/m3-a/2026-12-08T01-58-32-507Z-9yT2Ly/`
- baseline：`.pi/verification/multi-agent-baseline/2026-12-08T01-58-32-783Z/`
- v3：`.pi/verification/agent-v3/2026-12-08T01-59-46-479Z-nHipZ9/`
- fixture：`.pi/verification/agent-remote-smoke/2026-12-08T02-00-45-236Z/`

评审修正轮当时未重跑两版真实 Pi 的全部 native/GUI13、路径/方法探针或 Linux 分发；第 3 节的对应结果是 `38f56de` 的历史证据，不能冒充评审轮重跑。后续 Step 9 已对 `a1c6fde` 补齐这些当前产物关联，见第 6 节。评审修正已按用户明确授权 amend 为 `a1c6fde`。M3 用户验收状态不变，未推送或发布。

## 6. Step 9 当前代码/产物证据再关联（按用户授权独立提交文档）

[当前接口审计](m3-interface-audit.md) 已关联全部 38 个 Agent 调用、11 个本机状态调用、7 个终端方法及 unsubscribe、5 个远程事件频道/18 个公开 change 的 schema、准入、最终写/发送边界与正反测试。生产/测试代码没有改动，仍与 `a1c6fde` 一致；旧 source manifest/产物 hash 不作为当前产物冒用。

本轮已用隔离 runner 对 Pi 1.7/实际 launcher 1.8 各重新执行 native21/ownership56/完整13套真实 GUI/v3、路径17与方法探针，正式 fixture gate7，以及当前 Linux dir 包9项回归。分发父环境首轮因误设 npm offline 拒绝自有 loopback registry（ENOTCACHED），该失败保留，调整隔离环境后9/9通过，未修改实现规避失败。合约探针另对全部调用/返回/客户端viewer策略与公开事件类型做枚举，但只属合约层，不替代真实 native/GUI 层。

准确命令、完成标记、当前源码与产物/包摘要及文档后补说明汇总于 `.pi/verification/m3-step9/2026-12-08T02-38-27-174Z/summary.json`。本轮只完成第9步的文档同步和接口/证据审计，不启动真实用户配置迁移、跨平台/live服务/发布，不标记用户 M3 接受。文档按用户明确授权独立提交，最终文档提交以 `git log -- docs/history/m3-interface-audit.md` 为准。
