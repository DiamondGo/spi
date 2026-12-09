# M4 第 9 阶段：回归、清理与交付记录

**9.6 技术门禁已通过，M4 已获用户验收（本地 Linux x64 范围，尚未发布）。** 入口基线 `7e9282f` 已完成本地 Linux x64 的 [Phase 8](m4-phase8-verification.md)。本页保留清理前、局部清理和 9.5 的记录；最终源码、实装与验收证据见 [M4 用户验收包](m4-user-acceptance.md)。

## 9.1–9.2 独立断言索引

| 计划条件 | 对应测试与断言 |
| --- | --- |
| 提交、独立拒绝条件、忙/压缩可排队 | [操作矩阵](../../scripts/fixtures/agent-operation-policies.test.ts) 分别变化 readiness、UI、过渡、health 和忙/压缩；[标准 IPC](../../scripts/agent-local-api.test.cjs) 检查 unknown 安全和严格 DTO 拒绝不入队。 |
| 交付时重验 UI、owner、队列与代际 | [生产 Pi backend 测试](../../scripts/pi-backend.test.cjs) 覆盖实际交付回调、最后一跳 lease；[Outbox 测试](../../scripts/fixtures/agent-message-queue.test.ts) 覆盖暂停、编辑、队列状态变化和迟到 ACK。新增用例检查交付回调已进入但未写入时关闭并复用 ID，旧回调零写入、不能改变新队列。 |
| 压缩各条件、锁、相同/相异指令 | [操作矩阵](../../scripts/fixtures/agent-operation-policies.test.ts) 单条件变化覆盖 ready/UI、无 health、recovering health、询问、队列、Stop、命名、关机和过渡；[压缩工作流](../../scripts/fixtures/agent-compaction.test.ts) 覆盖单飞、冲突、锁后编辑/排队、已暂停队列不恢复以及换代后的迟到结果。 |
| 模型、选项、重命名、建议名称、用量和恢复队列 | [操作矩阵](../../scripts/fixtures/agent-operation-policies.test.ts) 区分各方法准入；[Pi backend](../../scripts/pi-backend.test.cjs) 检查 capability/scope 和 RPC 边界。 |
| 生命周期、审批与 YOLO | [独立安全事实](../../scripts/fixtures/agent-safety.test.ts)、[能力约束](../../scripts/fixtures/agent-capabilities.test.ts)、[交互仲裁](../../scripts/fixtures/agent-interactions.test.ts)、[原生反馈/审批转接](../../scripts/extension-ui.test.cjs)、[健康检查/恢复](../../scripts/session-health.test.cjs)：UI、停止、过渡、当前所有者与自动化开关分别断言。 |
| Core 无导入副作用、身份隔离、投影、正式包隔离 | [Core](../../scripts/application-core.test.cjs)、[Manager](../../scripts/fixtures/agent-manager.test.ts)、[Store](../../scripts/agent-store.test.cjs)、[投影](../../scripts/agent-projection.test.cjs)、[多 backend 双窗口](../../scripts/agent-remote-smoke.cjs)、[产物门禁](../../scripts/phase8-artifacts.cjs)。测试替身与正式产物的结论分开。 |
| v3 只读、发送前权限与代际围栏 | [v3 测试](../../scripts/agent-v3.test.cjs) 包含实际 Noise 主机的零发送、owner/token/role/代际和断线不重放断言；[真实 Pi 所有权矩阵](../../scripts/pi-context-ownership.test.cjs) 补充文件归属与替换围栏。 |
| 迁移、降级与恢复 | [只读导入](../../scripts/legacy-agent-import.test.cjs)、[状态引导](../../scripts/agent-bootstrap.test.cjs)、[状态存储](../../scripts/agent-state-store.test.cjs)、[恢复](../../scripts/session-health.test.cjs) 检查旧字段保留、坏源和变化提示、原子状态与失效回执；不把合成 profile 等同真实用户迁移。 |
| 既有 Pi 与 GUI 功能 | [现有源码基线](../../scripts/agent-baseline.cjs)、[真实 Pi GUI/v3](../../scripts/pi-backend-smoke.cjs)、[正式分发](../../scripts/distribution.test.cjs) 分别验证源码、GUI 操作和实际安装链；不能互相替代。 |

## 已落地的清理

### 旧恢复测试的后继对照

| 原断言 | 当前后继与证明范围 |
| --- | --- |
| 旧健康回执不能覆盖较新的健康或运行状态 | [Pi 会话健康测试](../../scripts/session-health.test.cjs) 中 `stale health replies cannot overwrite a restarted process or newer streaming events` 分别延迟跨进程和同进程的原生健康回执。该测试覆盖 Pi manager；不将它表述为独立的同代际 renderer IPC 回执竞态测试。 |
| 恢复期间保留草稿和图片 | [标准 Store 换代测试](../../scripts/agent-store.test.cjs) 中 `generation replacement via recover/onBindingReplaced uses new replica, preserves draft/images/UI, and drops cross-gen events` 在失败和成功分支均检查草稿、图片；[真实恢复冒烟](../../scripts/session-recovery-smoke.cjs) 另验证取消、重试、历史引用、草稿和暂停队列，不声称覆盖图片。 |

- `3c75284`：新增 Outbox 写入前关闭反例。
- `48b42cf`：移除无调用方的旧队列包装；生产 YOLO 不再提供模拟 UI/生命周期的测试专用决策。单测使用共享决策，会话健康测试使用实际 manager 的执行事实。
- `828e35c`：稀疏 PATH 和实装包测试迁到标准 Agent API，覆盖 Node 路径选择、真实回环模型往返、历史重开和二次启动。后续 P3 补强了两处断言：保存的 Node 被移除时须返回标准 `unavailable`，恢复可执行文件后新开会话须成功；关闭旧会话后，新会话须从空历史开始，并在首次回环任务后生成不同的持久历史引用。标准接口不暴露原生错误正文。
- `b35cb18`：真实终端测试同步剪贴板，并固定 shell 提示符，减少临时长路径引起的重绘干扰；保留真实粘贴、PTY 回显和执行结果断言。
- `f606941`：标准 Pi 会话、目录与管理操作不再通过旧 façade。原生读取仍属于同一个 Pi owner；写入仍经 AgentManager 注册的端口，未旁路原有校验。
- 本轮阶段性清理：正式 Core 和 preload 已退役旧终端、YOLO、布局/置顶、模型/思考/上下文用量、压缩、审批、命令查询及队列写入入口。正式 Core/preload 测试逐项断言对应方法与频道不存在；真实 GUI 验证改走标准调用。旧布局与置顶由只读导入器读取，Core 测试核对导入后旧文件原字节未变。

**9.5 完成：** [正式 Core](../../src/main/applicationCore.ts) 与 [preload](../../src/preload/index.ts) 不再注册或暴露旧会话、历史、队列读取和原生事件。移除过渡 façade、旧工作区及远程 v2 回退；Pi 原生读取、已注册写端口和只读旧数据导入器保留。移除的旧界面单测由标准 Store、GUI、投影与确定性真实 Pi 套件承接；旧远程数据面由 v3 权限、订阅、发送和真实联测承接。M3 第 1 步探针只用于历史重现。

## 已有执行记录

- 清理前：源码基线 **36/36**；真实 Pi 原生与所有权矩阵分别 **21**、**56**；双 Electron 测试替身 **7/7**；严格 Linux 分发 **9/9**。整组真实 Pi GUI 首轮未通过；首次走稀疏 PATH 的输入 launcher 为符号链接，实际 launcher 修正后的一次运行因源清单变化不计为正式通过，随后正式运行在终端粘贴超时中断。终端专项复跑通过，但不替代整组联合回归。
- 局部清理后：类型检查、YOLO、扩展 UI、会话健康均通过；标准接口稀疏 PATH 专项通过；重建 Linux x64 后，启用标准工作区断言的严格分发 **9/9**。
- 固定基线 `f606941`：源码 **36/36**、真实 Pi **1.8.0** 原生 **21**、所有权 **56**（模型调用为零）、正式 GUI/v3 **13/13**、双 Electron 测试替身 **7/7**、重新构建的 Linux x64 实装 **9/9**。报告目录在 `.pi/verification/` 下，分别为 `multi-agent-baseline/2026-12-08T06-25-32-228Z/`、`pi-backend-smoke/2026-12-08T06-27-02-140Z/`、`agent-remote-smoke/2026-12-08T06-28-45-912Z/`；实装入口为下述本机目录的 `direct-distribution.log`。
- 本轮阶段性清理基线：正式 Core/preload **15 项**、源码 **36/36**、真实 Pi GUI/v3 **13/13** 通过。日志位于 `.pi/verification/m4-phase9/20261208-terminal-retirement/` 的 `final-write-retirement-*` 文件；底层源码和 GUI 报告分别位于 `.pi/verification/multi-agent-baseline/2026-12-08T07-08-35-668Z/` 与 `.pi/verification/pi-backend-smoke/2026-12-08T07-09-36-454Z/`。本轮没有重新验收安装产物。
- 9.5 完整切换：清理后的隔离源码基线 **36/36**（含正式 Core/preload **15 项**及只读导入 **38 项**），双 Electron **7/7**，真实 Pi 原生 **21 项**、文件所有权 **56 项**、真实 GUI/v3 **13/13** 通过。记录位于 `.pi/verification/m4-phase9/phase95-*`；独立 v3 测试清除旧测试依赖与调用后单独重跑 **23/23**，报告目录为 `.pi/verification/agent-v3/2026-12-08T20-21-33-683Z-mqPIke/`。可选真实模型高级冒烟只做了语法检查。本轮未重打或验收安装产物，不作为 9.6 交付。
- 阶段性原始日志位于本机 `.pi/verification/m4-phase9/20261208T055809Z/`，不随仓库分发。这些历史运行未测试真实用户配置、外部模型、真实 Dev Tunnels 或其他平台实机。完整清理后的 9.6 验证、最终本地候选包证据及用户接受状态见 [M4 用户验收包](m4-user-acceptance.md)；尚未推送或发布。

固定基线 `f606941` 的本地 Linux x64 摘要（不是公开发布产物）：

| 本地文件 | SHA-256 |
| --- | --- |
| `spi-0.3.8-linux-x64.tar.gz` | `6a2a2e19524db4532ad934dcfc195cfa7b7bf416b122e1fdbe405eabbc753430` |
| `release-manifest.json` | `814ae6b07de28af63d1189e050448342e312ce8ac2f8b1c07c037959b3a3e197` |
| `app.asar` | `0b178dfc155ada1c6698c6684ea4c82e4672ee381e8a64404b4a870032406284` |
