# M3 C 停电中断交接（2026-12-06）

> **用户因服务器将停电要求中断并完整记录。现已停止功能实现。C 未完成、未提交、未通过联合验收，M3 未接受。请勿把当前工作树或旧 A/B 绿灯当作 C 完成。**
>
> **恢复更新（2026-12-07）**：本文件第 0/4/5 节的中断点已全部完成 —— out 已重建、baseline 36/36、probes 11/11 真实执行、native 矩阵 v3 successor 完成（Pi 1.7.0/1.8.0 各 56/0）、A 13/13、B 全绿，并已提交为 **`524d785`**。该提交的用户评审给出 Request Changes，3 P1 + 3 P2 已修完（含本文件第 6 节列的 client `pending` 回执与 protocol 可省略参数审计）。下面保留原交接作为历史现场；当前真实状态以 `docs/multi-agent-backends.md` 第 35 节和 `docs/history/m3-implementation-plan.md` 为准。仍未完成：第 8 步正式双 v3 GUI/`agent-remote-smoke`、Linux dir 分发回归、修复的提交授权。

## 0. 接手先做这些

1. 阅读 `AGENTS.md`、本文件、`docs/history/m3-implementation-plan.md` 第 7–9 步、`docs/history/m3-b-preparation.md`。
2. `git status --short` / `git log -3 --oneline` 核对 HEAD 仍为 **`4cd03349e4471eff9fce272d9c869b8ea746926d`**，分支 `refactor/multi-agent-backends`。用户原有未跟踪 `AGENTS.md` 保持不改、不暂存。
3. 保留全部未提交 C 代码。最后一次对 `scripts/pi-context-ownership.test.cjs` 的批量编辑 **整体拒绝、未应用**，该文件相对 HEAD 无 diff；不要回滚它，也不要误认为它已支持 v3。
4. **先 `npm run build` 再跑依赖 out 的测试。** `out/` 落后于最后的 clientService / agentStore 源码，之前 Core/API 的定向绿灯不是最终全快照证明。
5. 无已知本轮测试、Electron、Xvfb、其他 agent worker 在运行；没有挂起的长命令需要恢复。停电前只做了日志/文档/快照记录，没有继续功能修改、提交或启动测试。

## 1. 目标、授权、Git 边界

- sPi 是 Pi GUI；仅 Pi 是生产 backend，不添加生产 fixture/任意命令模板/provider 管理。
- M2 已由用户明确验收关闭，accepted source `fd90ee876f3da124ae9ba49466ccf660732e66a7`；M2 收尾 docs `7062ec6`。
- M3 计划 commit `21389cfacad96bace97b44e8f70d9b9dfdc16f97`。
- A 最终 `a4aa90144b2f1d841b0cc4c63788be0d4c6d6636`（含 4P1/4P2/P3 discovery cache 修复），用户评审通过。
- B 独立 `4cd03349e4471eff9fce272d9c869b8ea746926d`，用户已授权提交，随后明确“评审通过，进行下一步”，据此开始 C。
- 当前 **没有 C commit/amend、合 main、推送或发布授权**；本轮不做任何 Git 写入。main 仍应为 `7adc29f725840390097679a32679c2aedbcf4541`。
- C 必须同一切换组激活标准 GUI / preload-main / 新 state / v3；不能加 runtime 新旧 App 开关或自动 v3→v2 fallback。代码当前是未完成的整体切换工作树，不是可发布中间版本。
- 原用户 HOME/config/Pi 安装/current/配对和原失败/验收证据不改。测试用临时 HOME/Pi/XDG/AppData、合成记录、loopback Noise/provider、私有显示；外部模型/真实 Dev Tunnels/发布另需授权。

## 2. 当前已应用的功能修改（均未提交）

### 正式装配与 renderer

- `src/main/applicationServices.ts`：提供统一的 `registerAgentWorkspace`、`createAgentHostProtocol`、`createAgentRemoteClient`、state/bootstrap/metadata factories、state channels 与 v3 codec/controlled errors。Core 仍只依赖 services 注入，import/create 被动性测试继续通过。
- `src/main/applicationCore.ts`：用同一 AgentManager 注册真实 workspace（agent/state/catalog/terminal）与 v3 host protocol；host 传入该 protocol，client 使用固定 v3 + 新 persistence 工厂；无半套 runtime flag。
- workspace 的本地资格允许本 Core 的活 main-frame 窗口，`windowHost` 由 main 的 remoteWindows map 决定。远程窗口 `agent-state:*` 在 client main 处理；标准 Agent/terminal/host home & directory 调用经显式 codec 转发固定 connection；未知/旧 Pi/launcher/机器通道不回退到 client。
- Pi `hasUi` 改为活本地窗口，或当前标准 target 的 v3 `hasLiveUi`（control + 已建立 interest）；不再用 connectedDevices 数量代替执行 UI。
- launcher 四通道 `pi:find/pi:set-path/node:get-path/node:set-path` 显式 localOnly，P3 discovery cache/revision/spawn validate 继续保留。
- 窗口关闭/crash 释放 workspace；远程窗口关闭释放本机 bootstrap scope；退出清理 workspace/protocol/终端/manager/host/client。
- `src/renderer/src/main.tsx` 正式导入 `AgentApp`，不再导入旧 App/preferences/remote/store。先读取设置和 main-owned remoteWindow，再构造 ports；host 查询失败显示受控 Retry，不假定 local。
- **新文件** `src/renderer/src/agentComposition.ts`：将正式 preload 的标准 API/state/terminal、prefs、host FS、launcher、remote、updates、launch requests 组合成 AgentAppPorts。不调用旧 Pi/native/layout API；remote 不提供可编辑 launcher/本机 updates/host management ports。
- `src/shared/types.ts`：forgetRemoteHost 返回标准 AgentForgetResult/undefined，UI adapter 转为 cleanup-skipped 提示形状。

### 旧写路径与新状态

- Core `layout:save` / `pins:toggle` 明确拒绝（Legacy workspace writes are unavailable），旧 read 兼容入口仍在。
- Core 原生本地 compatibility history delete 只做权威文件回收，不再读改写旧 config 的 pinned/layout；标准历史删除仍由 A 的 catalog/state coordinator 管新 state。
- `src/main/remote/clientService.ts` 已去掉旧缓存 config/layout 写分支。默认 persistence 也使用 `createAgentRemoteMetadata` + `createAgentStateStore`，原子 patch 当前配对、保留 layouts 的原值/缺席和未知键；forget 配对优先、新 state 清理不阻塞配对删除。loadLayout/saveLayout 只留抛错兼容入口，不再写文件。
- 注意：底层 RemoteClientService 的 protocol 参数仍可省略来测试旧 v2 engine；正式 Core 只能走 `createAgentRemoteClient` 固定 v3。这不是运行时降级。可在 C graph/gate 再审计这点。
- Core remote catalog deleted 事件调用 client bootstrap.removeReferences(remote host scope, affectedReferences)，再转发 metadata 给对应 renderer。只清 host 已证明引用；不猜 locator/path，无法证明的 client 别名保留。
- **待复查**：上述 client removeReferences 的 `pending` 回执目前被 Core 忽略，坏 client state 的控制提示/后续显式清理尚需 C 联合验证，不能悄悄重置或重放删除。
- `src/renderer/src/agentStore.ts`：catalog deleted 对精确 owner/profile/locator 匹配项调用既有 removeTabInternal，防止未绑定的恢复失败占位标签再次保存。未证明的别名不删；rename 仍只 invalidation、不 patch/clone replica。
- 已打开标签的 closed 事件本就 removeTabInternal；因此没有新建 deleted/tombstone/draft 状态。此前分析中的“所有关闭标签都会重存”已纠正。删除/close 移除标签沿用旧语义，不把它混同恢复/代际替换保留草稿的要求。

## 3. 已应用的测试/映射演进

- `scripts/settings.test.cjs`：quit/settings 模拟宿主注入新 workspace/bootstrap/protocol factories，保留 inert startup/quit/identity 断言。
- `agent-state-store.test.cjs` / `legacy-agent-import.test.cjs`：反转“生产尚不接新 state”历史图断言，改为当前生产必须链接 state/bootstrap/workspace/importer；纯模块被动性/无 Electron/Pi 依赖断言保留。
- `application-core.test.cjs`：新 remote-client factory DI；验证新 state 真实桥初始化/restore/autosave 的双 Core 隔离，旧 layout/pin 写拒绝且旧字段/未知键不变；launcher legacy fields 仍可原子配置；旧 compatibility delete 不再改旧 shortcuts。生命周期/清理/late discovery/单实例等原断言保留。
- `agent-local-api.test.cjs`：正式构建 Core+正式 preload，模拟边界+fixture backend、真实 Noise/v3；测试 v2 incompatible，完整38方法 read/control，raw viewer 控制请求零 host handler，raw legacy ID/path/alias/send 零进入，服务端原始 native 事件零发送，v3 control interest 的 UI facts；远程窗口读 host B，state scope 留 client，不能编辑 client/host launcher。仍保留两个 Core 相同 ID 隔离、未知字段清洗、Outbox/交互/旧代/crash 测试。
- `agent-client-state.test.cjs` / `remote.test.cjs`：默认 client 也不能补/写旧 layouts，旧 load/save 抛错；保留 atomic metadata/forget/bad-state 等原门禁。remote.test 的 v2 engine 测试仍有效但不代表生产协议。
- `agent-store.test.cjs` 新增不可用 restore placeholders 的已删除引用移除/未知别名保留回归。
- `m3-baseline-probes.cjs`：N08 合成 host ID 改为合法 fingerprint 形状，以适应严格 metadata parser。
- `docs/history/m3-feature-test-mapping.md` N08 记录 C successor 意图，A1 历史失败不改。**N08 当前真实执行仍待补，见下一节的重要纠正。**

## 4. 实际执行过什么（不能升级为最终 C 证据）

持久日志已复制到：`.pi/verification/m3-c-interrupted/2026-12-06T17-16-42Z/logs/`，`log-index.json` 给出每份 SHA/大小/完成标记。

1. 首轮 `npm run typecheck`、`npm run build` 成功。
2. 首轮完整 baseline **31/36**，报告 `.pi/verification/multi-agent-baseline/2026-12-06T17-02-53-114Z/`。失败恰是 settings、agent-state、legacy-agent-import、application-core、agent-local-api 五项（先前聊天说六处，精确记录在此纠正）。原因：fixture 缺新 factories / 旧 M2 未切换图断言 / 旧写路径预期 / 全 local-only 预期。
3. 上述演进后定向执行均成功：settings17、state17、import38、Core21、正式 local/v3 API15。
   - API 报告 `.pi/verification/agent-local-api/2026-12-06T17-07-45-103Z/`。
   - **这些 Core/API 测试使用的是当时 out，晚于它们的 clientService/agentStore 修改未在该 out 中。必须重建全量重跑。**
4. 默认 client 去旧分支后：`agent-client-state`12、`remote`22、typecheck 成功。
5. 新 store 回归首次失败在测试把 layout 误传为 mock 的 phase（0项占位而非2项），改为 `createBootstrapMock('initialized', layout)`；随后 agent-store **19**成功。typecheck 也成功。
6. **重要：** 曾运行 `node scripts/m3-baseline-probes.cjs`，exit0 但该模块只导出函数，日志0字节，没有任何 probe 完成标记。**不能算 N08 或任何 probe 已运行。** 应执行 `npm run test:m3-baseline -- --probes-only`（或 runner 的正确入口）重新收集；此前聊天中的“probe通过”在这里明确纠正。
7. 还没有在最终当前源码上重跑完整 baseline / A / B / C 联合门禁；没有任何 C 下真实 Pi、实际 Electron 标准正式入口、双 v3 GUI、Linux dir package 验收。

## 5. 精确中断点：native ownership 矩阵升级未应用

正在修改 `scripts/pi-context-ownership.test.cjs` 以从正式 Core/v2 隔离矩阵演进为正式 Core/v3 successor；最后 functions.edit 的 edits[6] 匹配2处，**整个 edit 调用拒绝**。`git diff -- scripts/pi-context-ownership.test.cjs` 为空已确认。

该文件当前仍：
- 顶部注释 real controlling-v2。
- 约61行 `new services.RemoteClientService(...)`（默认 v2 hello），当前 Core 生产 v3 会拒绝，不能直接作为成功矩阵跑。
- 约78–79/115行用 remote `session:open/get-messages` 建立合法 public Legacy owner；应改为标准 `agent:open` + reference + subscribe/snapshot 的真实 v3 正例，不能用 adapter 把标准 DTO 转回 Pi DTO。
- 约88–93、141、157、172–173、211行依赖 remote legacy scans/pins/native paths/get-state/close；C 中应显式断言旧 RPC 被拒绝，并用标准 historyList/snapshot/close 检查授权共享和 fences 结束后历史仍可见。
- local `pins:toggle` 已退休，不能再拿它造测试；新状态/bootstrap/pins 需要正规初始化/标准端口。建议矩阵启动后通过 agent-state:get → restore-begin → restore-complete 模拟正式初始化。
- 保留原56个真实SDK new/switch/fork、before/terminal/late-ready、取消、后台、并发/嵌套、实际管理恢复/角色 handoff、writer claim 和零模型断言，不可为了过关删掉/跳过保护。
- M3 v3 的合法标准 scope 可读取显式 list/open 的标准 binding；M2 的“v2 永远看不到 local-only standard”的语义不要错误平移成 v3 所有标准会话都私有。v3 旧 native/session 路由仍全部拒绝，未订阅不发内容，过渡期/未知 owner 仍 fail closed。

## 6. 继续工作的建议顺序

1. 先核对当前 diff、重建，跑类型与本节定向单元；确认 C 的整体 source graph 不导入旧 App/store/PiState/PiRecord/native解析或 raw fallback，正式 main/client 不可能写旧 layout/pinned/layouts。旧本地 compatibility native 入口仍在，不能成为 v3 后门。
2. 完成 native 矩阵的真实 v3 successor（上一节），显式 pin Pi1.7 与当前 launcher 版本；用 `scripts/fixtures/pi-probe-resolver.cjs` 证明实际图，不猜 dist 路径。命令入口 `SPI_TEST_PI_PATH=... node scripts/pi-context-ownership.test.cjs`，严格 modelCalls=0。
3. 建立 C 的正式 `agent-remote-smoke` / joint gate：直接加载当前 out 的正式 applicationCore/services chunk/preload/**正式 renderer**，fixture 从 scripts/fixtures 经服务边界注入，不能重编译另一个 core 或生产 fixture 开关。
   - A 的 `scripts/agent-gui-smoke.cjs` 是 standalone registerAgentWorkspace/AgentApp 的真实GUI+PTY fixture，不是正式 Core/入口，也不是真实 v3。原 B 的22组是真实 Noise/TCP + prepared workspace，不是 native-Pi 双 GUI。不能拿它们代替 C 合同。
   - 必须验证 no-Pi→settings/backends→配置后不重启可用、再次改 Pi/Node 新writer新选择/旧writer不重启、初始化前零普通保存/自动恢复、layout/pins/两个 host 不串、viewer历史只read attach、StrictMode/重连不自动open、不确定写不重发、删除预检/cleanup-pending/忘记配对坏 state、终端同设备双连接与恢复退役、退出计数。
   - `SPI_XVFB_BINARY=/tmp/spi-xvfb/root/usr/bin/Xvfb` 先前可用，重启后先确认文件/依赖存在，只用私有display。
4. 更新并跑完整 baseline36、A successor、B v3、N08/其它 legacy characterization successors；不能只改旧断言而不加新保护，也不要把历史原报告改成成功。
5. 真实 Pi1.7/当前：native围栏矩阵、正式本地/双 Electron v3 GUI、既有 Pi smoke/paths/method probes；仅 deterministic loopback，不用外部真实provider。保留 Linux dir 外部两MJS/ASAR/nativePTY/实际打包Core启动回归，不扩成阶段8安装发布验收。
6. 逐套新报告、source/build/log哈希、完成标记、坏源/零字节负例、旧文件摘要；检查 client cleanup pending 的提示、严格默认拒绝、已接受后台任务不继承旧caller、UI通知在FIFO稳定后发出。普通metadata维持3MiB历史0全量克隆。
7. 完整技术门禁后更新跟踪文档并请求用户 **M3 整体验收**；在此前不进入原总阶段8，不提交/合main/推送/发布（Git仍需新明确授权）。如果本轮只能完成部分，明确报告未完成和失败，不标 C/M3 ready。

## 7. 已接受历史证据和参考入口

- B 最终：`.pi/verification/m3-b/2026-12-06T07-28-27-759Z-HB8mfQ/`，A13/base36/v3-22/native56x2、351哈希。`commit-association.json` 对应 `4cd0334`；旧 `verify-integrity.cjs` 断言当时 precommit HEAD和源哈希，**不能在当前 C 工作树直接运行并期待通过，也不要改它**。
- B native1.8/1.7：`.pi/verification/pi-context-ownership/2026-12-06T07-29-40-422Z/`、`2026-12-06T07-29-52-332Z/`，均56/0models；不是C证据。
- A P3 最终：`.pi/verification/m3-a/2026-12-06T05-56-57-589Z-eymQtZ/` 与 cache-amend-association.json；A4P最终 `.pi/verification/m3-a/2026-12-06T04-06-11-626Z-S4P7nk/`；原始A `.pi/verification/m3-a/2026-12-06T02-27-19-227Z-WSdusA/`。全部保持历史时点。
- M2验收主记录 `.pi/verification/m2-review-27274e9/2026-12-05T19-29-33-527Z/`（final-audit/acceptance/user-acceptance/commit-association）。原失败 `.pi/verification/m2-acceptance/2026-12-05T03-01-50Z/` 不动。
- managed launcher 以前为 `$HOME/.pi/agent/bin/pi`（当时1.8），pinned1.7 真入口 `$HOME/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`；重启后以实际图/版本为准，别改安装/current。
- 当前中断目录内 `tracked-worktree.patch` 是**记录文档更新前**的 tracked 功能 diff 备份，`agentComposition.ts` 是当时未跟踪新文件的副本。工作树仍在时不要盲目重复 apply；后续 checkpoint manifest 才是最终保存状态。
- `plan.md` / `.pi/plans` / `.pi/verification` 为忽略本地记录。本文件和 tracked implementation plan 自包含；不依赖忽略文件才能理解目标和待办。
