# M3 A 包第 1 步：功能、权限、测试映射与失败基线

> **历史 A1 映射。**本文“当前”“后续”“not-executed”均指 A1 采样时点，保留原始反例和证据层次，不据此判断现在的完成状态。当前 38 个标准调用、11 个本机状态调用、7 个终端方法、事件/权限/最终边界和 successor tests 见 [Step 9 当前接口审计](m3-interface-audit.md)；联合技术结果见 [Step 8 验证记录](m3-step8-verification.md)。

本步已获实施授权，入口基线为 `21389cf`，M2 已接受源码仍为 `fd90ee8`。这里保留 A1 时点映射与首次反例；A1–A4 的最新 successor tests/准备进度见 [A 包交付](m3-a-preparation.md)。本步只增加测试工具、映射和实施记录，**不切生产 GUI/store/preload/main，不开 v3，不改真实配置/安装/配对**；不提交或重写历史 commit。

实施契约以 [M3 计划](m3-implementation-plan.md) 为准。机器可校验的详细源文件、标准接口、权限、既有 suite、反例及后续门禁集中在 [迁移矩阵](../../scripts/fixtures/m3-migration-matrix.json)，避免把不存在的模块写成已实现。`test:m3-mapping` 校验每个源文件/suite/gate 的落点与唯一性。

## 功能清单

表内“既有”只说明已有自动化覆盖的层次，不代表标准 GUI/v3 已验收。精确 npm suite 见矩阵；后续 G 门禁全部须补对应正式接线测试，不能以本表替代。

| ID | 旧功能/组件 | 标准迁移目标与权限边界 | 既有测试族 | 后续门禁 |
|---|---|---|---|---|
| F01 | App 初始化、布局恢复、导入/跳过/来源提示 | client-local bootstrap，初始化和一次恢复完成才允许 autosave | importer/state | N01、G01 |
| F02 | App/NodeSettings、Pi/Node 发现与手动选择 | 独立 manager；availability read，路径 local-only；只影响新 writer | core/runtime/settings | G02 |
| F03 | store 新建、已开复用、并发点击 | host open-or-attach；control open，viewer read attach；caller 等待者不拥有共享 flight | API/catalog/projection | G03、G04 |
| F04 | SessionList/RecentSessions、目录/近期/别名 | host/backend/profile/opaque reference；不得 cwd/native-ID 猜身份 | catalog/sessions | G04、G05 |
| F05 | 置顶与跨窗口刷新 | host 新 local.pinned；get read，toggle control，标准 pins 通知 | state/catalog | G05 |
| F06 | SessionActions 手动命名/AI 建议/live title | suggest 与 rename 分开；control，经 writer 权威；标准 catalog 通知 | workspace/AI/catalog | G05 |
| F07 | 历史回收、失败保留标签和队列 | control；state 预检、writer-first、已提交/cleanup-pending receipt；不改旧两文件 | workspace/catalog | G05 |
| F08 | ChatView/Diff/Markdown/文本/thinking/tool/图片/复制/折叠 | ID-addressed 标准消息/blocks；subscribed read、展示态本地 | corpus/projection/workspace | G06 |
| F09 | InputBar/SessionTabs、草稿/图片/滚动/导航 | UI state 与权威 replica 分开，binding 变代保留输入，不持久化草稿/图片 | workspace/navigation/health | G06 |
| F10 | normal/priority、steer、native follow-up | 三种语义分开；调用 lease 到提交点，后台 drain 用当前会话资格 | queue/manager/health | N04、G07 |
| F11 | PendingMessages 编辑/revision/取消/暂停/折叠 | 复用真实 Outbox；native 已接受队列只读；不复制队列内核 | workspace/API | G06、G07 |
| F12 | Stop、实际取消返回内容恢复到草稿 | control；生命周期原顺序；只消费本次 receipt 一次，不从 snapshot 重放 | lifecycle/API/extension | G06、G07 |
| F13 | select/confirm/input/editor、form | 标准 inquiry/form/answer；read 仅看，control 单次答复，迟到/取消不再写 | interaction/contract | N04、G06、G07 |
| F14 | 能力 unknown/unsupported、YOLO、无保护确认 | host 动态安全门控；未知拒绝，知情确认非持久且不授予 YOLO | safety/capability/projection | G06、G07 |
| F15 | 模型/思考/选项/命令与错误 | 标准发现 read、选择/调用 control；不把 native/config tunnel 放回 GUI | contract/API/backend | G06、G07 |
| F16 | 上下文用量、手动/自动压缩、`/compact` | usage read；compact control/host 自动门控；不支持/拒绝保留草稿图片 | context/compaction/workspace | G06、G07 |
| F17 | HealthBanner/RecoveryDialog、失败重试/close | 四管理态、独立 management handle、typed 管理操作；缺历史拒绝 | health/lifecycle/projection | G08 |
| F18 | 断线、初始 snapshot、revision/overflow | 复用 AgentSessionReplica；只读 resync；禁止重连 open/写重放 | projection/API | N02、G06、G08 |
| F19 | 终端隐藏/重挂/ACK/背压/清理 | generation + terminal + 当前 control attachment；恢复开始关闭旧代，不重绑 | terminal/remote/workspace | N03、G09 |
| F20 | RemoteSettings/ReadOnlyRemoteView、pair/角色/撤销 | connection scope 与 device 身份分开；v3 拒 v2、不自动降级/重配对 | remote/API isolation | N03、N04、N09、G04、G10 |
| F21 | host 事件、工具进度合并与慢 peer | 显式策略/codec；session 缺 ID/兴趣拒绝；相邻同工具 per-target 单槽位 | remote/projection | N05、N06、N09–N11、G10 |
| F22 | DirectoryTree/@文件补全、AppSettings/NodeSettings | home/list-dirs/list-files 是 host read；四个 Pi/Node 路径接口 remote:false | settings/core/remote | G02、G10 |
| F23 | pair/connect/rename/forget | local 设置；原子 patch 配对，不写缓存旧 layouts/unknown；坏新 state 不锁住 forget | remote/import/state | N08、G01、G05 |
| F24 | App 布局/窗口/启动目录/二次实例 | host-bound 新状态；保留失败条目；恢复一次，不双写或重新自动打开 writer | launch/window/import | G01、G06 |
| F25 | Quit/更新重启、内存消息提示 | manager 本机 owner/未交付数，不依赖旧 Pi facade；机器操作 local-only | settings/updates/core | G02、G08 |
| F26 | 中文/英文、热切换、错误/通知 | locale client-local；错误 code-only，不转发 provider/native 正文 | settings/API | G01、G06、G10 |
| F27 | M2 completion、claims、单 writer、旧 ready/回调 | 复用已接受 backend 权威，不加第二队列/owner map、不中断旧保护 | ownership/protocol/health | N07、G11 |

图片边界：旧 corpus 的 history 只证明文字提取，不证明完整图片历史显示；标准消息图片、图片输入保留、复制/Markdown/Diff/布局均需 G06 正式 GUI 检查。通用 form/非 Pi/profile/无保护等形状只在 test-only backend 宿主中验证，不增加生产 fixture 通路。

## 当前可执行反例及证明边界

`Nxx` 不把 M3 需求缺口伪装成失败的 M2 验收；`Gxx` 是后续标准接口/正式接线的门禁，当前明确 `not-executed`。

| ID | 触发与期望 | 本步证明层 | 初次观测/应保留状态 | 实施落点 |
|---|---|---|---|---|
| N01 | 在 queued import 前 autosave 空布局；拒绝、不晚补写 | 真实 state/importer + 临时源文件 | 保护：无早建文件、导入 tabs/pins 保留；**不是 GUI bootstrap** | 第 3 步 G01 |
| N02 | legacy store resync 的 getState 报会话缺失；不得 open | 真实 legacy store + IPC 边界记录 | 缺口：自动 open=1；不声称实际 GUI/新 replica | 第 4 步 |
| N03 | 同一设备 key 的两条 Noise 连接，control/read-only；向 owner 发终端输出 | 实际 TCP/Noise/host + raw peer 观察 | 缺口：两连接各 1 包；数据为合成终端 payload，非 PTY | 第 5 步 G09 |
| N04 | control handler await 中断开原连接并使 conn2 接管，再释放 await | 实际 TCP/Noise/host + deferred 合成 handler | 缺口：迟到写计数=1；viewer 初始写被拒是正向控制；**不是 Pi 原生写证明** | 第 2/5 步 G07 |
| N05 | host broadcast 未知频道、无 session ID 的 pi:event | 观察 raw ipc.event，在 client 白名单之前 | 缺口：未知/无 ID 各 1 包；不能拿 client 丢弃作 host 证明 | 第 6 步 |
| N06 | A1→文本2→B3→A4，随后进度5→close | 真实 PeerOutbox + sender recorder | 缺口：`[2,4,3]`；close 仅发 closed，缺最后进度；不是标准游标/网络测试 | 第 6 步 G10 |
| N07 | outer transition 中 ready、无关/嵌套拒绝、最后匹配 terminal | 真实 PiFileOwnership 内核 | 保护：outer claim 保留、未观察/发布前 fenced；不是安装版 Pi | 第 2 步、G11 |
| N08 | 合成配对+旧 layouts/unknown、新 state 损坏后 forget | 真实 RemoteClientService + 临时磁盘 | A1 历史缺口是旧 layouts/unknown 被写掉；C successor 使用统一原子配对路径，已真实执行为 satisfied（pairingRemoved/oldLayoutsPreserved/unknownPreserved/badStatePreserved 均 true），历史报告不改写 | 第 3 步 |
| N09 | M2 local-only agent:event 经 v2 broadcast | 实际 Noise raw peer | 保护：0 包，不放松 M2 隔离 | 第 5/7 步必须保留 |
| N10 | 已命名、无兴趣 session 的 pi:event | 实际 Noise raw peer | 保护：0 包 | 第 6 步必须保留 |
| N11 | 缓冲 running progress 后权限失效/退订 | 真实 PeerOutbox + 可变最终权限 | 保护：丢弃、0 包，不在撤销时 flush | 第 6 步必须保留 |

迁移实现不能只修旧 legacy 被测对象使这些数字变绿。应在矩阵所列步骤中增加**标准 API/正式接线的 successor tests**，最终移除旧生产通路并验证旧通道在 v3 不可达；旧反例可作为历史 characterization 保留，不能掩盖正式标准路径的缺测。

## 后续门禁责任

- G01–G05：初始化与双 host 新状态、动态 launcher、共享 open/viewer attach、标准 catalog/pins/部分提交；见计划第 2–5 步。
- G06–G09：标准 store/正式 GUI、调用 lease 与后台 drain、失败 management/replacement barrier、generation/attachment PTY；不可用本步 mock/内核观察替代。
- G10：真实 v3 调用/事件策略、版本拒绝、host 实际发送字节与 per-session 单槽位。
- G11：Pi 1.7 与当前选择、54 项上下文矩阵/原始复现、实际 GUI/PTY/Linux dir 资源链。**本步不运行已安装 Pi、GUI、模型或包验证**，原 M2 通过记录不自动成为 M3 通过证据。

## 命令、结果与完整性

```sh
npm run test:m3-mapping
npm run test:m3-baseline -- --probes-only
npm run test:m3-baseline
npm run test:m3-baseline -- --probes-only --require-ready
```

- 完整模式复用 `test:agent-baseline` 原 36 组隔离测试/类型/隐私/build 命令；不把新命令塞入旧 runner 导致递归，也不改历史 M2 报告。旧 runner 的 stage 标签按历史保留，不据此判 M3。
- 每次新建 `.pi/verification/m3-step1/<timestamp>-<unique>/`：`summary.json`、`source-manifest.json`、`mapping.log`、`baseline.log`（完整模式）、`probes.log`、`probes.json`，关联新跑的底层 baseline 目录/哈希。临时 HOME/Pi/XDG/AppData 与自有 cache 清理；不复制用户配置/环境或报告合成配对密钥。
- `satisfied`、`gap-reproduced`、`regression`、`probe-error` 分开。漏执行/重复/错误/保护回归均不能完成收集。退出 0 仅指完整性和适用保护成立，**不表示迁移缺口已修复**。
- `step1Passed=true` 还要求完整基线通过、矩阵自检通过、11 探针完成、源文件运行前后不变及用户 AGENTS 原文不变；probes-only 永不声称完成整个第 1 步。报告明确 `m3Ready=false`、11 组后续门禁 `not-executed`。
- `--require-ready` 在本步完成收集但尚未跑联合验收时退出 2；执行失败退出 1。本 runner 刻意不是 M3 总验收入口，不能据此自动启用 v3/提交/发布。
- 运行结果与精确源码/日志哈希以各次报告为准；第一次仅探针观测用于固定反例，不预设完整基线通过。所有旧 BLOCKED、修复和用户验收记录保持不变。
