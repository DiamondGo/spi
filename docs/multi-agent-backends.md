# 多 Agent 后端：实施基线与功能矩阵

## 当前进度与证据边界

**M3、M4 均已获用户验收。** [M3](history/m3-user-acceptance.md) 完成标准 Agent 工作区、新持久层和远程 v3 切换；[M4 用户验收包](history/m4-user-acceptance.md) 记录了旧 IPC、旧渲染器、过渡 façade 和 v2 回退清理，以及最终本地 Linux x64 候选包的回归与实装证据。生产后端仍只有 Pi，旧数据只读导入器保留。M4 验收不等于跨平台验收或发布，未验证范围以验收包为准。

下文保留迁移前基线与各阶段的历史记录，旧路径、功能矩阵及当时的状态说明不代表当前生产实现。M2 的历史用户验收基线为 `fd90ee8`；当前实现的验证和限制见上方 M3、M4 验收材料。Pi 功能缺失应报告 unsupported，不能静默退化为模型提示或假成功。

相对路径均从仓库根目录起算。测试名指 `package.json` 的 npm script；源码的具名方法是主要定位依据，避免提取时行号失效。

## 1. 功能责任矩阵

| 功能 / 所有者 | 当前实现证据 | 确定性测试证据 / 限制 |
| --- | --- | --- |
| Pi 原生：每会话 RPC 进程、请求 ID、响应/事件分离、退出诊断 | `src/main/pi/piSession.ts`：constructor、onData、sendCommand、terminate | `test:launch`（含 pi-session）；新增 `test:agent-fixtures`；UTF-8 跨 Buffer 仍有缺口，见 §6 |
| Pi 启动适配：发现入口、Windows npm shim、Node >=22.19、argv/环境 | `piFinder.ts`：findPi；`piInvocation.ts`：entryFromShim、nodeForPi、validateNodePath、piInvocation | `test:launch`；保留 wrapper 参数，探测不带 bridge token/Node preload；Windows 实机未测 |
| Pi 原生：文本、思考、工具调用/结果、历史、错误 | `piSession.ts`；`src/renderer/src/store.ts`：messagesToItems、applyEvent；`components/ChatView.tsx`、`DiffView.tsx` | `test:agent-fixtures`、`test:session-health`；旧流式 renderer 仍操作最后 assistant/block，不是稳定 ID 投影 |
| Pi 原生：图片、normal/steer/follow-up | `piManager.ts`：sendPrompt、submitMessage；`shared/types.ts`：ImageRef | `test:session-health` 的 steer/图片/held outbox；`test:workspace-ui` 的草稿/附件；发送给 Pi 带 `type:image`；不宣称历史图片已有完整渲染 |
| Pi 原生队列：steering/followUp、clear_queue、queue_update | `piManager.ts`：queues、getState、abort；`store.ts`：restoreQueuedMessages | `test:session-health`、`test:extension-ui`；与 GUI 可编辑 outbox 不是同一个队列 |
| GUI 自有：outbox、FIFO、优先级、revision 编辑、nonce 去重、容量、失败保留 | `messageQueue.ts`；`store.ts`：submitDraft；`components/PendingMessages.tsx` | `test:workspace-ui`、`test:session-health`、`test:agent-fixtures`；不确定交付不自动重试；dispatching 不可编辑 |
| Pi 原生：started/queued/handled、最终 settled、重试/压缩事件 | `messageQueue.ts`：drain；`piManager.ts` 的 agent_start/agent_settled；`store.ts`：applyEvent | `test:agent-fixtures`、`test:context-usage`、`test:workspace-ui`；严格语义见 §3 |
| Pi 原生：模型、思考级别和可用命令 | `piManager.ts`：getAvailableModels/getAvailableThinkingLevels/setModel/setThinkingLevel/getCommands；`renderer/src/sessionSettings.ts` | `test:launch`、`test:remote` 及类型检查；逐条件拒绝回归后续补齐；模型列表与选项不由 sPi 猜测 |
| Pi 原生：当前上下文用量、原生手动 compact | `shared/contextUsage.ts`；`piManager.ts`：getContextUsage、compactSession；`store.ts`：submitDraft | `test:context-usage`、`test:workspace-ui`；用当前 contextUsage 而非累计 token；`/compact` 不走普通 prompt |
| Pi RPC 询问：select/confirm/input/editor | `extensionUi.ts`：receive/answer/finish；`store.ts`：extension_ui_request；`ChatView.tsx` | `test:extension-ui`、`test:agent-fixtures`；原生无通用多选/组合表单/custom TUI 支持 |
| 专用 bridge：token ready、tool_call/user_bash 执行前门控 | `permissionExtension.ts`：approve、tool_call、user_bash、session_start；`piManager.ts`：startSession 的私有请求 | `test:yolo`（含 session-bridge）、`test:extension-ui`；仅这两个扩展 hook，不是 OS 沙箱或任意扩展进程拦截 |
| GUI 自有：YOLO 一次性自动代答，不改 Pi 权限 | `yolo.ts`；`extensionUi.ts`：recognizeToolApproval、autoAllow | `test:yolo`、`test:extension-ui`；部分支持，仅 permission-modes 兼容完整 select 格式，不能认证扩展来源；只答当前 `Allow` |
| 专用 bridge：AI 名称建议，不污染对话/自动改名 | `permissionExtension.ts`：spi-session-title-bridge；`piManager.ts`：generateSessionName、titleResults | `test:ai-naming`、`test:workspace-actions`；使用当前模型/历史 API、无工具、maxRetries=0；支持探测，错误分类脱敏 |
| Pi 原生 + GUI 自有：live 名称 / 离线名称 / 删除历史 | `piManager.ts`：renameSession/deleteSessionFile；`sessionFiles.ts`；`index.ts`：mutateSession | `test:workspace-actions`；live 走 RPC，offline 追加 session_info；验证 Pi 历史根/文件头/非符号链接，停止写者后进 GUI 回收站 |
| GUI 自有：身份去重、最近历史、pin、旧布局 | `piManager.ts`：open/sessionFileKey；`sessionScanner.ts`；`piFinder.ts`：load/saveLayout、load/togglePinned；`store.ts`：openSession | `test:sessions`、`test:workspace-actions`、`test:launch`；同 cwd 新会话独立；旧数据格式保持不变 |
| GUI 自有：Stop、按需健康检查、显式恢复 | `piManager.ts`：abort/checkSession/recoverSession；`shared/sessionHealth.ts`；`store.ts`；`SessionRecoveryDialog.tsx` | `test:session-health`、`test:extension-ui`；没有后台探针提示词或自动重启；等待旧写者退出，不自动重放，恢复后 YOLO off / 队列 paused |
| GUI 自有：终端、目录导航、用户消息导航、窗口/偏好/退出 | `terminalManager.ts`；`renderer/src/terminals.ts`；`DirectoryTree.tsx`；`userMessageNavigation.ts`；`settings.ts`、`windowState.ts`、`quitController.ts` | `test:terminal`、`test:workspace-actions`、`test:workspace-ui`、`test:question-navigation`、`test:settings`；本轮 PTY 为 mock，不代替 native smoke |
| GUI 自有：远程配对、角色、会话兴趣、传输/背压/重连 | `remote/{protocol,hostService,clientService,rpc,secure,noise}.ts`；`api/registry.ts`；preload | `test:remote`；v2 loopback/合成流，不是真实 Dev Tunnels；host 事件拒绝与新 API 隔离尚待 M2/M3 |
| GUI 自有：更新、安装、图标、原生产物安全 | `updates.ts`；`packages/pi-spi`；`scripts/{distribution,after-pack,security-policy,icons}.cjs` | `test:app-updates`、`test:installer`、`test:native-build`、`test:icons`、`test:security`；合成包/策略通过，不代表正式安装产物通过 |

表内未带目录的 Pi 文件都在 `src/main/pi/`。旧 `IpcApi`/Pi DTO 位于 `src/shared/types.ts`，preload 是 `src/preload/index.ts`，本地与 v2 消费格式尚未切换。

## 2. 逐操作准入清单

### 2.1 生命周期与读操作

下表以 manager 为基准；§2.4 再叠加 IPC 层限制。`health` 缺失不自动等于 healthy；只有明确写“严格 healthy”的操作使用该标准。

| 操作（`piManager.ts`） | 当前条件、异步复验与副作用 | 证据 |
| --- | --- | --- |
| open / startSession | 已保存文件按规范路径/别名去重；closing 不复用；并发 open 单飞；新会话不按 cwd 去重；新建时拒绝 shutdown，cwd/bridge 需存在；get_state 与 token ready 均完成才成功；异步后验证当前 owner/closing，失败 retire/kill 并清理 | `test:sessions`、`test:launch` |
| close | recovering 拒绝；不存在幂等；先标 closing、关闭 outbox、hold/stop、取消询问，再 abort/关流；已退出时清身份/发 closed | `test:sessions`、`test:session-health` |
| closeAll | 先标 shuttingDown，再把**所有**会话标 closing/hold，最后逐个关队列/取消询问/关流，避免观察者重入放行 | `test:extension-ui`、`test:settings` |
| listSessions / getCwd / sessionAlive / sessionInTransition / sessionFile / sessionForFile | 被动查询；list 排除 closing/exited；getCwd 要求存在且非 closing；transition 包含 recover/delete/close/compact；历史别名按规范路径查找；这些方法彼此不是同一个可用判断 | `test:sessions`、`test:session-health`、`test:workspace-actions` |
| getState | 存在；get_state 后验证同 runtime/非 closing；更新文件身份；只在 markResponsive 的生命周期/流可写条件允许时恢复健康；附上最后权威原生队列副本 | `test:session-health` |
| getMessages | 存在；读历史后重验同 runtime/未退出/非 closing | `test:session-health`、`test:context-usage` |
| getContextUsage | 存在/未退出/非 closing/recovering；每会话单飞；返回后验证同 runtime/未退出；只发 get_session_stats，不启动模型任务 | `test:context-usage`；close/recover 等独立反例待补 |
| getAvailableModels / getAvailableThinkingLevels / getCommands | 各自只检查存在，再调用相应原生读取；不能借用提交或压缩的严格条件 | 源码清点、类型检查；逐方法测试待补 |
| getPendingMessages / getPendingExtensionUi | outbox 快照要求队列存在；询问列表要求会话存在，返回克隆；不执行任务 | `test:workspace-ui`、`test:extension-ui` |
| checkSession | 同会话单飞；不存在/closing/shutdown 拒绝；recover/compact 返回当前 health；已退出发 exited；按需 get_state，必要时 get_messages；异步后重验 owner/过渡/活动 revision，活动进度优先于迟到失败 | `test:session-health` |
| recoverSession | 同请求单飞；存在/非 closing/delete/shutdown；已保存历史必须存在；先注册恢复锁，再发布 health/冻结 outbox/hold/取消询问；等待 old.terminate 真退出再启动替代，复用 runtime ID；失败保留身份/队列，不自动创建无历史替代会话 | `test:session-health`、`test:launch` |

### 2.2 提交、交付与可选写操作（不能合并判断）

| 操作 | 当前条件与行为 | 证据 |
| --- | --- | --- |
| submitMessage | getCwd 的存在/非 closing + ready + 活 GUI + 非 delete/recover + health 非 unresponsive/exited；忙或 compact 中可进入 outbox。不是严格 healthy。priority 无 GUI 手动 compact reservation 时可探测；活跃 run 的原生自动压缩支持原生 steer 排队（§13 评审修正），手动/未知压缩保守等待；get_state 后重验当前 runtime/closing。消息校验后才交付 | `test:session-health`、`test:workspace-ui`；缺失/过渡/健康逐条件反例后续补齐 |
| MessageQueue.drain → manager deliver 回调 | Queue 自己判断 paused/draining/waiting/busy/队首 pending/当前队列实例；await state 后重查队列实例、暂停、busy、队首/编辑；settled epoch 避免旧忙状态覆盖新空闲。manager 在实际 prompt 前独立重查存在/非 closing/活 GUI，不复用提交检查；失败项留 failed 且 paused，不自动重试 | `test:workspace-ui`、`test:session-health` |
| 旧 sendPrompt | 存在；**无 compact/recover/delete 且 health 严格 healthy**；normal → prompt，steer → prompt streamingBehavior:steer，followUp → follow_up；图片带 type:image。不能简单改成更宽的 submitMessage | 源码清点；专门拒绝矩阵待补 |
| edit/update/finishEditing/cancelPendingMessage | 队列/消息存在，revision 一致；dispatching 拒绝；edit 置 editing、revision++，finish 还原 pending/failed；update 校验内容/总容量；取消重读队首可继续 drain | `test:workspace-ui` |
| resumePendingMessages | recovering 或 health 非严格 healthy 拒绝；再 resume；需要时按需校准，非自动恢复 | `test:session-health`；独立健康状态反例待补 |
| abort（Stop） | recovering 拒绝；不存在返回空原生队列；先 pause、suspending 计数++、hold，再 clear_queue（3s），再取消询问，再 abort；finally 减计数；并发 Stop 期间不答复；不把清队列失败当作原生内容已取回 | `test:extension-ui`、`test:workspace-ui` |
| renameSession | 名称非空/≤120/无控制字符；recover/delete/close 拒绝；存在；set_session_name 不走普通 prompt | `test:workspace-actions`；过渡逐项反例待补 |
| deleteSessionFile | 找到 live 身份时拒绝 recover/delete/close；先 deleting、freeze/hold/取消询问，terminate 后再调用 remove；失败保留已退出 tab/outbox，finally 释放 deleting | `test:workspace-actions` |
| generateSessionName | 同会话单飞；存在/无 compact/recover/delete/close/shutdown；读状态后 streaming/compacting 拒绝；get_commands 验证 bridge 来源路径；调用前重验 runtime/退出/delete/recover；bridge 再检 ctx.hasUI/model/API/idle/历史；30s 模型取消、40s RPC/结果等待；不自动 set_session_name/改模型/重试 | `test:workspace-actions`、`test:ai-naming`；其余独立拒绝项待补 |
| setModel / setThinkingLevel | 各自拒绝 compact/recover，再检查存在，调用原生命令；目前方法内没有提交门控那一整组条件，不要在清点时虚报 | 源码清点；逐条件拒绝测试待补 |
| compactSession | 指令格式先验；同指令在途合并/异指令冲突；**仅新压缩**要求存在/未退出/无 transition/shutdown、ready、活 GUI、严格 healthy、不 running/suspending/naming、无待答询问、outbox 无项（含 paused/editing） | `test:context-usage`；完整初始拒绝矩阵待第 4/9 阶段补齐 |
| compact 的异步阶段 | 先 block 队列再 get_state；重验 runtime/退出/close/recover/delete；native 不 streaming/compacting 且有 model；原生 compact，10min 超时、错误分类脱敏；仅当前 runtime 刷新 state/history；finally 释放本次 reservation/wake，**不 resume paused**；锁后新提交可排队，不能因它们重新拒绝已获准压缩 | `test:context-usage`、`test:workspace-ui` |

### 2.3 执行、人工答复与 YOLO 三条路径

| 路径 | 当前独立限制 | 证据 |
| --- | --- | --- |
| bridge approve（Pi 子进程内） | ctx.hasUI、等待前 signal 未 aborted；只接受 allow，等待后再次检查 signal。tool_call 拒绝返回 block/terminate，user_bash 拒绝返回 cancelled。此处 UI 通道不等于主进程窗口存活 | `permissionExtension.ts`、`test:yolo` 中 session-bridge |
| 主进程私有执行请求 | 当前 runtime 未 retired/替换/退出；token 前缀匹配；活 GUI；非 close/delete/recover/unresponsive；YoloPolicy 另检 ready/非 stopping、cwd/tool 非空字符串、input 为非数组对象且 JSON 大小 ≤1MiB；失败关闭 | `piManager.ts` startSession、`yolo.ts`；`test:yolo`、`test:extension-ui`；生命周期组合反例待补 |
| canAnswer（人工答复） | 存在/非 close/delete/recover、health 非 unresponsive/exited、无 suspending、活 GUI、ready；写流前检查 stdin 可写；具体询问仍 pending/未过期，类型和值/选项合法，单次仲裁 | `extensionUi.ts`、`piManager.ts` constructor；`test:extension-ui` |
| canAutoAllow（自动代答） | 所有 canAnswer 条件 + ready/非 stopping/YOLO enabled + 完整兼容 tool select + 自动资格未过期；只能写当前请求的 `Allow`，不写永久/project/global/bypass | `test:extension-ui`、`test:yolo` |

Stop 进行中人工答复与自动代答都冻结；Stop 完成后新普通询问仍可人工回答，YOLO/执行 hold 直到下一 agent_start 才释放。YOLO off **不是**执行 deny，也不额外制造审批。普通反馈/认证/计划确认不自动答复。

询问 ID 单次使用，pending ≤128/recent ≤2048；Pi 显式 timeout 有限；人工无限等待不捏造期限，自动审批资格上限 10min。审计只保留 ID/结果/兼容适配器/工具名，不写答案或命令正文。

### 2.4 不能漏掉的外层限制

`src/main/index.ts` 限制也是迁移责任：

- `requireAppWindow` 限制历史改名/AI 命名/删除；语言、名称、目标文件需校验。
- `mutateSession` 按规范文件身份加锁；open 相同历史时不能跨过文件操作锁。
- GUI 历史改名额外拒绝 `sessionInTransition`（包括 compact）；manager 的 rename 自身列表更窄，不能只搬其中一层。
- 删除前/真正 trash 前均检查 session 文件；只在成功 trash 后尽力清理 pin/旧 layout。失败不丢草稿/outbox。
- 远程 host 的控制/只读权限、session interest、owner，终端的 session/terminal/owner 和流控限制均独立于 manager 门控。
- `ApiRegistry.handle/on` 目前默认 remote:true；只读 allowlist **不能**限制控制端。M2 的新 agent:* 必须逐项显式 remote:false，不能依赖默认值。
- 当前 host broadcast 未按通道总白名单拒绝，只对 pi:event 按订阅过滤；client 白名单不是 host 零发送证明。M3 需整体改。

## 3. 固定的 ACK、队列与终态语义

- `started`：原生接受并开始运行；`queued`：原生接受并排队；都不是模型任务完成。GUI handoff 成功移除已交付项，但等待后续 settled/校准才自动交付下一项。
- `handled`：扩展命令等已处理而不启动普通模型回合；outbox 不等待一个永远不会来的 agent_start/settled。
- 没有 disposition 的旧 Pi 响应：保留当前 get_state 校准兼容路径，不假造 handled。
- `agent_end`/message_end/文本结束 **不等于**最终完成；只有 `agent_settled` 触发 manager 清 running、取消旧询问、解忙和 renderer streaming=false。压缩 reservation 存在时不提前 drain。
- `queue_update` 是原生 steering/followUp 的权威内容，getState 返回副本；GUI pending queue 另有 snapshot version/revision/nonce，不把两者互换。
- `clear_queue` 只恢复实际返回的原生文本；Stop 先清再 abort。不能据此臆造退回图片、恢复暂停 outbox 或声称所有工具已确认取消。
- `tool_execution_update.partialResult` 是累计结果，替换而非追加；远程只可合并这些快照，文本 delta 不可丢。

这些语义已由 `test:agent-fixtures`、`test:workspace-ui`、`test:extension-ui`、`test:context-usage` 固定 sPi 消费行为；第 3 阶段仍需对正式 Pi 做 isolated smoke，不能只凭合成 ACK 声称所有 Pi 版本都支持。

## 4. 原生 UI / 私有控制分类

| 记录 | 当前处理 | 迁移要求 |
| --- | --- | --- |
| 正确 token 的 spi-permission-ready / spi-title-result notify | manager 内消费，title 还关联当前 session/request；不发聊天/远程兜底 | 保留 runtime/generation 关联，不能转公开 notification 或审批 |
| spi-permission token select | 独立执行请求，按生命周期检查并回 allow/deny | 不展示为用户反馈，不反向伪造 Pi 事件 |
| 公开 notify | 原始记录经事件出口，renderer 加扩展 status；无回复，不结束任务 | 标准通知保留级别；**旧 renderer 未保存 notifyType**，新增标准投影时补齐，不能声称旧 UI 已保留 |
| select/confirm/input/editor | ExtensionUi 单次 pending/仲裁，GUI dialog | 只映射这四种 Pi 询问；多选/组合表单用独立假后端测试 |
| setStatus/setWidget/setTitle/set_editor_text | 旧 renderer 忽略，不落 raw，不改草稿 | 显式保留限制，不把它们误当请求或覆盖用户输入 |
| 未知 extension_ui_request/custom TUI | 旧 renderer 同样忽略，没有完整 unsupported 呈现 | 第 3/7 阶段明确 unsupported，不能猜测答案 |
| entry_appended | 旧 renderer 忽略内部簿记 | 不展示原始会话元数据 |
| 未知非 UI 事件 | 旧 renderer raw JSON 兜底 | 后续变受控诊断；不能把当前 raw 兜底描述成已脱敏 |
| 原生输入的 spi_* 伪造结果 | manager 拒绝；GUI 自有结果仅由本地组件生成 | 保持来源边界 |

## 5. 不可变数据、资源及安装入口

- `electron-builder.yml`：appId `com.kexie.spi`，productName `sPi`；不变更默认 userData、spi 命令、npm 包名和更新体系。
- `electron.vite.config.ts`：独立构建 `src/main/pi/permissionExtension.ts` → `out/main/permissionExtension.js`；开发 manager 用该路径。
- `electron-builder.yml`：上述输出 → extraResources `spi-permission-extension.mjs`；打包 manager 从 resourcesPath 查找。同名 bridge 必须在正式 core/chunks/安装清单中可定位；源码测试不替代资源检查。
- 更新 helper：`dist/release/spi-installer.cjs`、`INSTALLER-NOTICES.txt` → resources；原生 node-pty 保持 asarUnpack；图标仍来自 build/icons。
- 旧 GUI：userData 内 `spi-config.json` 保存 piPath/nodePath/layout/pinned；`piFinder.ts` 当前部分 getter 会 mkdir，除 Node 写入外多数写入非原子；后续拆分时保留未知键并移除导入/构造的真实 I/O。
- Pi 历史根来自 `PI_CODING_AGENT_DIR` 或默认 Agent 目录的 sessions；`sessionScanner.ts` 当前模块级固定根路径，实例化改造时必须移到注入边界。安全定位/离线名称/回收站不能上移成公共层任意 locator 读写。
- v2 client 的 layouts 仍是旧 LayoutState；M3 前正式生产不启用新活动布局，不把旧字段改成新格式。
- `packages/pi-spi/extensions/launcher.ts`：Pi `/spi`/`/spi-install` 只在显式命令触发；SPI_PERMISSION_TOKEN 防递归；GUI 启动传 `--cwd`。`packages/pi-spi/lib/installer.cjs` 和 `launchRequests.ts` 保留 CLI 解析与 cwd 校验；不接管正在运行的 TUI。

## 6. 基线执行结果、样例与待补门禁

运行：

```sh
npm run test:agent-fixtures  # 只测合成 corpus 与当前 Pi 消费行为
npm run test:agent-baseline  # 隔离运行类型/确定性/安全/隐私/源码构建
```

首次实施基线（Node v24.22.2，Linux x64）：**22/22 命令通过**，输出 331 行 PASS（包含 test:yolo 聚合重复，不作为独立用例数）。原始日志与 summary 位于本地忽略目录 `.pi/verification/multi-agent-baseline/2026-11-30T06-10-12-951Z/`。后续执行自动生成自己的时间戳目录，失败返回非零。

| 命令组 | 结果 |
| --- | --- |
| typecheck；launch；sessions；session-health；workspace-actions；ai-naming；yolo | 全通过 |
| extension-ui；workspace-ui；context-usage；question-navigation；terminal；remote | 全通过 |
| settings；app-updates；installer；native-build；icons；security；agent-fixtures | 全通过 |
| check:privacy；build | 全通过 |

已有警告：`test:session-health`、`test:workspace-ui` 的 React SSR `useLayoutEffect does nothing on the server`，本次没有新增生产组件或抑制警告。

隔离：每条命令有独立 HOME/USERPROFILE、Pi 目录、XDG/AppData、temp 和 npm cache/config，不继承提供商凭据或 Node preload。隐私扫描只为识别真实 home 路径保留原 HOME，不读取真实设置。mock Pi/PTY、合成包和 loopback 仅供测试；安全策略测试不是在线 npm audit。退出只清理本次自建临时根，不按名字杀其他进程。

合成样例在 `scripts/fixtures/pi-agent-events.cjs`：Unicode/emoji/组合字符/LF/CRLF/U+2028/U+2029、thinking/text/toolcall、累计工具结果、四种询问、公开/私有 notify、忽略 UI、队列/重试/压缩。`scripts/agent-baseline.test.cjs` 当前 8 组检查，复用真实 parser/manager/queue/store 模块，进程与模型均 mock；该 corpus 不是生产后端，生产入口无加载开关。

**明确缺口（不能据此宣布 M1 通过）：**

1. 原始基线的 `PiSession.onData` 对每个 Buffer 单独解码 UTF-8，存在跨字节损坏。**第 3 阶段已修复**：单一 PiRuntime 使用 StringDecoder，并用真实 runtime 穷举所有字节切分点，另测流关闭/迟到响应/进程退出；见 §9。原 reference decoder corpus 检查仍保留，不用它冒充运行时回归。
2. §2 标注的逐操作/逐初始条件反例尚未全部独立断言；尤其 compact 的询问、编辑、health=recovering/缺失、Stop、命名、shutdown 等，及 setModel/setThinking/rename/context/resume 的独立拒绝项。第 4/9 阶段按清单补齐，不能用一个 busy 测试顶替。
3. 首次基线当时未运行 GUI/Pi/v2 smoke；**第 3 阶段已补正式构建入口 + 本机安装版 Pi + loopback 模型的本地/远程 smoke**，见 §9。正式安装产物、跨平台实机、真实模型、真实 Dev Tunnels 仍未验收，`test:distribution` 未运行；不据此声称正式包通过。
4. 多后端契约/FixtureAgentBackend 已在第 2 阶段新增（见 §7），不属于上述首次 22 项基线的原始结果。applicationCore 的 4.1 提取与隔离见 §10；新持久层、新 agent IPC、标准 GUI 和 v3 仍未实现。

## 7. 第 2 阶段：标准契约与独立测试装配

| 新模块 | 责任 |
| --- | --- |
| `src/shared/agent/types.ts` | runtime/后端/profile/opaque reference/host 地址；能力等级、scope、证据；无 provider 的模型 key；可编辑/未知选项；生命周期/执行/压缩/任务终态/传输分离；GUI outbox/原生队列、实际取消退回、内存知情确认及分类错误 |
| `src/shared/agent/messages.ts` | 稳定 message/block/tool/file-change ID、显式父子归属，append/replace 变更、消息结束原因和 code-only 错误；文件路径仅描述输出，不赋予公共层文件 I/O 权限 |
| `src/shared/agent/interactions.ts` | 工具审批与普通反馈分离；单选、多选、确认、单/多行、组合字段；默认值/必填/选项 ID；请求结构与答复校验；不含自动代答或审计答案正文 |
| `src/shared/agent/events.ts` | 后端 sequence 与 owner generation/revision 分离；状态/消息/工具/交互/通知事件，backend snapshot 与含 GUI 队列的完整 session snapshot |
| `src/main/agents/agentBackend.ts` | AgentBackendDefinition / AgentBackendSession、核心与可选语义操作、catalog 类型；没有任意 sendCommand；部分能力仅在显式匹配 scope 时 requireAgentOperation 可用 |
| `src/main/agents/agentBackendRegistry.ts` | 显式静态装配、重复/缺失 ID 校验、实例隔离；无 env/CLI/配置/IPC/动态代码加载 |
| `scripts/fixtures/fixtureAgentBackend.ts` | 仅测试内存后端：非路径 locator、无 provider 模型、动态能力、多选/表单、稳定内容更新和请求式取消；不放 src、不作为生产回退 |
| `scripts/fixtures/agent-contract.test.ts`、`scripts/agent-contract.test.cjs` | 独立契约测试宿主、真实类型检查、无外部 API 的 VM 导入检查、生产 main/bridge 源依赖图排除 fixture |

评审修订前阶段 1–2 回归：`npm run test:agent-baseline` **23/23 命令通过**；当时契约测试为 10 组行为检查 + 2 项导入/源依赖图检查。日志位于本地忽略目录 `.pi/verification/multi-agent-baseline/2026-11-30T06-22-11-035Z/`。已有 SSR 警告与 §6 相同。

运行 `npm run test:agent-contract`；测试宿主临时输出到 `.spi-test/agent-host/`，不写 out，结束清理本次输出。`tsconfig.agent-tests.json` 单独 typecheck fixture/测试，防止只用 esbuild 擦掉类型错误而漏验；标准模块也由原有项目 typecheck 覆盖。

契约测试覆盖非路径身份、同 cwd/多 profile/不同后端的独立测试对象、host 地址形状、无 provider 的模型、缺失/动态/部分能力、目标 ID 的 append/replace、文件变更、JSON 快照、表单字段/选项/必填/重复答复、取消/过期、请求式取消不冒充终态、Pi 四种询问/部分门控的可表达性及旧 IpcApi/PiState/LayoutState 兼容。host 地址检查仅是 DTO 形状，不是尚未实现的 manager/远程隔离验收。

能力数据仅描述与传递事实；本阶段没有把这些类型当作已生效的执行策略。安全能力 unknown 时的执行拒绝、知情确认的生命周期、一次性自动答复仲裁、owner/generation 检查、独立操作门控仍由第 4 阶段实现。原 `src/shared/types.ts`、preload、旧 renderer、PiManager 和 v2 协议未改。测试依赖图检查也不等于 out/asar/npm/正式产物隔离验收；那些仍需第 8 阶段的完整门禁。

## 8. 阶段 1–2 评审修订决定

以下意见全部采纳，仍仅修改尚未接入生产的契约与测试，不提前实施 Pi 适配或新 GUI：

- **压缩独立建模**：`AgentBackendState.compaction` 为必填的 idle/compacting/unknown 状态；活动压缩区分 manual/automatic/unknown 触发。它可与 running、stopping、active task 共存，不把 compaction_end 当作任务完成。手动 compact 能力与自动压缩观察状态分开。
- **原生队列与退回内容**：`optional.nativeQueue` 声明只读观察能力，`optional.returnQueuedMessagesOnCancel` 独立声明取消退回能力；`state.nativeQueue` 缺失表示不可用/未知，空 items 才表示已知为空。保留顺序、重复文本及后端确实提供的图片，不能编辑或用它替换 GUI outbox。
- **取消的一次性回执**：`AgentCancellationResult.returnedMessages` 只承载本次后端实际移除并退回的内容；缺失与已确认返回空数组不同。即使停止 unconfirmed，也可有已退回内容；退回不证明工具/任务停止，不推断剩余原生队列为空。该回执不进事件/快照或 resync，不自动重发；后续 manager/GUI 还需做单次消费与合并最新草稿的集成测试。Pi clear_queue 只返回文本时不补造图片。
- **消息结束与错误**：`AgentMessage.ending` 表达 stop/tool-use/length/aborted/error/unknown，error 必须带分类错误；消息结束仍不改变 task settled 或 transport health。Pi 原生 toolUse 将由适配器映射为 tool-use，未知原因映射 unknown，不把原始 provider 结构传给公共层。事件与首次历史使用相同消息 DTO。
- **模型错误策略（仅传 code，显示文案留在界面）**：适配器仅在本地分析原生错误，标准消息错误 DTO 只有封闭枚举 `code`（auth/rate-limit/context-limit/request-options/model-unavailable/network/timeout/provider-error/unknown），没有 message、原始响应、URL、headers、认证信息或其他任意文本。`createAgentMessageError` 只按白名单构造新的 `{ code }`，未知/畸形候选值回落为 unknown，不展开或强制转换原生对象。第 7 阶段 renderer 按 code 选择中文源文案，再调用 `src/shared/i18n.ts`，每个本地/远程窗口使用自己的语言设置；契约和 host 不生成英文 fallback 或预翻译文本。TypeScript 结构类型不等于运行时字段过滤，后续 IPC/远程入口仍须验证并按白名单重建 DTO，不能直接转发带额外字段的原生错误对象。第 3 阶段须测试实际 Pi 错误转换，第 7 阶段测试错误的中英文展示/切换/消退；本轮只改未接入生产的契约与测试，旧 GUI/v2 原样显示 Pi errorMessage 的兼容行为不改，也不宣称其已脱敏。
- **审批请求结构**：`validateAgentInteraction` 校验字段/选项/默认值 ID 及审批 actionFieldId；审批动作字段必须是真实、必填的单选，actions 与 choices 按 ID/标签一一对应，不依赖顺序；重复/不匹配/非法 effect（非枚举值）/多个 allow-once 拒绝。枚举中的 unknown effect 或没有 allow-once 的纯人工审批可以存在，不能自动选择持久授权。fixture 入缓存/发事件前校验，答复前再验；后续实际后端与 manager 的事件/快照入口同样必须验证。结构一致不认证来源，不替代 Pi 格式识别、scope、生命周期和单次仲裁。

新增契约反例均运行在独立测试宿主，包括畸形审批零事件/零缓存/零答复、不从历史快照猜测取消退回、text-only 退回不附图、自动压缩与 Stop 并存、消息错误经事件/快照保留且不冒充任务终态。

首次评审修订后的完整隔离基线：`npm run test:agent-baseline` **23/23 命令通过**，其中契约测试为 **15 组行为检查 + 2 项导入/生产源依赖图检查**，类型检查、安全/隐私和构建均通过；已有 SSR 警告不变。本地报告：`.pi/verification/multi-agent-baseline/2026-11-30T06-37-14-614Z/`。本次依然未执行 GUI/真实 Pi/v2 smoke 或正式包验收。

追加评审采纳：移除 AgentMessageError.message 和契约中的英文表。编译期检查拒绝自由文本/任意错误码；运行时检查归一化结果及消息事件/快照都只有 code，原生对象的额外字段不会被工厂复制。追加修订后隔离基线 **23/23 命令通过**，包含 **16 组契约检查 + 2 项隔离检查**；本地报告 `.pi/verification/multi-agent-baseline/2026-11-30T07-21-54-675Z/`。标准 GUI 尚未接入，因此本轮不声称已完成中英文错误展示；对应 i18n 映射及 UI 回归保留到第 7 阶段。

### 提交与集成边界澄清

评审指出得对：最初只写了 M1（1–3）完整验收后合入 main，而第 1–2 阶段已按用户要求直接在本地 main 提交。为此次阶段 1–2 准备增量记录一个窄例外：文档、合成样例、测试、以及**未被生产入口及其传递依赖导入**的标准契约/registry 可提前在本地 main commit/amend 供评审；不包括 Pi 提取/生产消费者接入/活动数据或协议切换。此例外不等于 M1 通过，不授权推送/发布，也不放宽第 3 阶段及 M2–M4 门禁。阶段 1–2 评审按用户要求 amend 本地提交，未移动分支、未改写更早的其他提交。第 3 阶段不使用这项提前提交例外，完成其适用源码/行为门禁后才单独创建新的本地 commit。

## 9. 第 3 阶段：PiAgentBackend 与旧 GUI/v2 共用运行时（M1）

### 实现与保持不变的边界

| 位置 | 本轮改动 |
| --- | --- |
| `src/main/agents/backends/pi/runtime.ts` | 唯一 PiRuntime；UTF-8 流式解码、LF/CRLF、对象帧检查、响应按 ID/command 关联；坏帧/迟到响应不作会话事件；管道关闭立即拒绝 RPC，但只在真实 exit/无 PID 的 spawn 失败时释放写者身份 |
| `src/main/agents/backends/pi/invocation.ts` | 迁移原 Node >=22.19、Windows shim、wrapper/argv/环境/登录 shell 探测实现，不升级 Pi/Node、不新增 Pi 最低版本门槛 |
| `src/main/agents/backends/pi/discovery.ts` | 提取无 GUI 配置依赖的入口查找；`piFinder.findPi` 仍从原 piPath 字段读取并委托，旧配置字段仍是路径唯一来源 |
| `src/main/pi/piSession.ts`、`piInvocation.ts` | 仅兼容导出，旧 PiSession 与 PiRuntime 为同一个 class，无第二份 parser/invocation |
| `src/main/agents/backends/pi/piAgentBackend.ts` | 正式 AgentBackendDefinition/Session；构造同一个 PiManager owner；原生命令标准操作、只读能力探测、类型化 unsupported/不确定交付、实际取消回执与退出等待 |
| `conversion.ts`、`projection.ts`、`capabilities.ts`（同目录） | Pi 专用白名单转换；稳定 message/block/tool ID 与 contentIndex，append/replace、工具累计快照、成功文件变更、四种询问/一次性审批 scope、通知等级、重试/压缩状态与 code-only 模型错误 |
| `src/main/pi/piManager.ts` | 仍持有现有队列/操作策略/执行保护/命名桥接；补 adapter 内部 runtime ID、原生 ACK、取消回执和等待退出入口。原 sendPrompt 的 void、abort 的 PiQueue 与逐操作原门控保持兼容 |
| `src/main/index.ts`、`electron.vite.config.ts` | 正式入口改由 PiAgentBackend 持有 `.legacy` owner；构建显式产出 `out/main/piAgentBackend.js`，index 直接导入它。正式后端原生测试也直接加载该产物，不重编译核心或替换共享模块 |

没有新进程队列或公共任意 sendCommand；AgentBackendSession 只公开标准语义操作。同一次会话的旧 API、标准操作和原始私有视图指向同一个 owner/runtime。模型 key 在 Pi 内映射，标准描述不带 provider/baseUrl/原生配置对象。ready/title-result 仍由原 token/generation 保护内部消费，标准通道额外过滤保留命名空间；旧 Pi 事件不被反向伪造。

旧 renderer/preload/Pi DTO/v2 协议/旧 layout/pinned/远程 layouts 未切换；没有新增 agent:* IPC 或远程事件出口。队列 FIFO/编辑/revision/nonce/容量、Stop 顺序、健康/恢复、命名/删除、模型/思考、压缩门控继续由原 owner 执行，第 4 阶段才拆通用管理。未改变 appId/userData/spi 命令/包名/更新体系，也不读取或迁移真实用户配置。

桥接源文件没有移动：开发/构建仍是 `out/main/permissionExtension.js`，打包仍映射 `spi-permission-extension.mjs`；node-pty、图标和安装 helper 的资源规则未变。新版后端构建入口是正式代码，不是 fixture host；源依赖图仍排除测试后端及激活入口。

### 契约补足与明确限制

- 为实际 Pi 事件补充原子 `history:replace`、displayName 和无错误正文的 retry 进度。消息结束/agent_end、压缩结束、ACK 与任务 settled 分开；当前状态和任务/传输不互相冒充。
- 原生队列只读视图只来自真实 queue_update；旧 getState 为兼容补出的空数组不能把标准未知队列变成已知空。取消结果只带本次 clear_queue 实际退回文本，abort 未确认也不丢该回执，不补图、不入快照/不自动重放。
- 普通反馈与工具审批分开；四种询问映射稳定字段/选项 ID，超时元数据非法则不声明兼容审批。setStatus/setWidget/setTitle/set_editor_text 显式忽略，未知 UI 返回受控 unsupported 诊断，未知非 UI 诊断有界且不带原始 JSON。
- 模型请求错误经适配器分类为 code-only；真实 Pi 的 401 原文已测试不进入标准事件/历史。公开 notify 仍是 Agent 内容，保留等级与文本；旧 GUI/v2 的原始错误/JSON 兼容视图未伪称已脱敏。标准 GUI 的中英文提示仍待第 7 阶段。
- **标准 snapshot 当前是部分支持**：仅空闲读取；活动任务或读历史期间有事件变化返回 conflict，不覆盖 live delta、不自动重放操作。第 6 阶段再完成首次历史与缓存事件/断线快照的原子合并，不用本阶段结果声称标准 GUI/resync 已可用。
- 统一历史 catalog/离线修改/回收站的标准入口仍待第 5 阶段；这些 Pi 功能目前在已保留并回归的旧私有 API 内，能力 scope 明确标记 legacy 范围。YOLO/bridge 也只是已验证的 permission-modes 格式和 tool_call/user_bash hooks，不是扩展来源认证、永久授权或 OS 沙箱。

### 本轮门禁与复现

```sh
npm run test:agent-baseline       # 25 个确定性命令，含 build/typecheck/security/privacy
npm run test:pi-runtime           # 10 组真实 runtime 类回归（mock 子进程）
npm run test:pi-backend           # 15 组 Pi 后端/标准转换/同 owner 回归（含 Pi 1.5 edit 评审修复）
npm run test:pi-backend-native    # 正式构建后端产物 + 真实安装版 Pi + 临时 loopback
npm run test:pi-backend-smoke     # 上述 native 集成 + 13 组正式旧 GUI/v2 smoke
# Linux 无系统 Xvfb 时，可显式提供仅用于测试的 SPI_XVFB_BINARY；无共享桌面回退。
```

原阶段提交的证据分层：确定性基线 **25/25 命令**；直接加载正式 `piAgentBackend.js` 的真实 Pi 集成 **4 组**（隔离会话、工具/Unicode/settled、handled/通知/命名、模型错误/取消回执）；真实 Electron 正式源码入口 + Pi + loopback 的 GUI/v2 smoke **13/13 组**：runtime-env、workspace-ui、extension-ui、yolo、session-actions、session-health、session-recovery、context-usage、question-navigation、terminal、remote、settings、app-updates。

原阶段提交报告：`.pi/verification/multi-agent-baseline/2026-11-30T08-01-29-735Z/`、`.pi/verification/pi-backend-native/2026-11-30T08-02-07-808Z/`、`.pi/verification/pi-backend-smoke/2026-11-30T08-02-08-275Z/`；native 报告绑定正式 main/backend/bridge 文件 SHA-256，GUI 报告保存结果及本次专属 sandbox 的日志/页面证据。各层测试不互相替代。使用独立 HOME/Pi/XDG/AppData/temp、最小环境、loopback 模型与私有显示；无系统 Xvfb 时只下载并解包到自建临时目录，不做系统安装/不访问用户桌面，清理只针对自身实例。

### 第 3 阶段评审修复与延期项

- **已修复 edit 变更缺失**：核对当前安装 Pi 1.5 的 `core/tools/edit.js` 后，转换按其 prepareEditArguments 归一化 edits 数组、JSON 数组字符串、单对象、JSON 单对象字符串；顶层 oldText/newText 仍按原生顺序追加，且不修改缓存参数。有原生 details.diff 时保留一条文件级变更（单项时同时保留前后片段），包括参数形状未知时的 diff 兜底；没有 diff 才按每项生成稳定 ID 的变更，不将离散片段拼成假整文件，不重复聚合 diff。失败/运行中工具不声明变更，缺失 path 不臆造路径。
- **补齐证据**：新增测试先在原实现上复现 edits[] 的空结果；修复后测试现代四种形状/旧格式混用/非法参数/空字符串/不变性及工具完成、最终 toolResult、历史重建的一致性。正式产物的原生集成加入实际 read → edit 调用，核对 Pi 1.5 数组参数、磁盘改动、实时 fileChanges 与历史 diff 一致；不是再用旧形状假样例替代。
- **本次修复门禁**：25/25 确定性命令通过（其中 Pi 后端回归增至 15 组），正式后端产物的真实 Pi 集成增至 5 组，GUI/v2 smoke 13/13 组通过。报告：`.pi/verification/multi-agent-baseline/2026-11-30T16-15-07-322Z/`、`.pi/verification/pi-backend-native/2026-11-30T16-15-44-349Z/`、`.pi/verification/pi-backend-smoke/2026-11-30T16-15-44-835Z/`；仍只是本机隔离 loopback 验收，不代表正式安装包/跨平台/真实外部服务。
- **明确延期到第 4 阶段：退出尾帧**。当前 runtime 的 exited 判断及 finish 清缓冲会丢弃 Node exit 后仍未读完的输出；只改 runtime 还不足，PiManager/投影层也有 exited guard。后续须在 exit 立即冻结写操作的同时读取到 stdout end/close，验证最后错误/Unicode 帧可展示，且不能复活已退出的健康状态、队列、审批/反馈答复。
- **明确延期到第 4 阶段：恢复退役通知**。旧标准会话目前在 runtime 被替换后只能拒绝调用/丢弃事件，未显式发出退役状态。AgentManager 接管 generation 时必须明确通知旧对象退役或按新 generation 换绑，更新 UI/订阅并阻断旧 ACK/答复/队列重放。现生产旧 GUI 不消费该标准对象；这里不声称此项已经解决。

范围仅本机 Linux x64 和当前安装版 Pi；SSR useLayoutEffect 已有警告未抑制。**没有运行正式安装包/asar/unpacked/npm 产物验收、test:distribution、Windows/macOS 实机、真实模型或真实 Dev Tunnels**，不声称这些通过。M1 源码/行为门禁完成不等于发布验收，第 8 阶段正式产物和任何提交之外的推送/发布仍需单独门禁与授权。上述第 3 阶段结束时尚未创建分支；M1 验收后进入重构分支的实际进度见 §10。

## 10. 第 4 阶段进行中：已完成 4.1 applicationCore

4.1 检查点完成时，工作区已位于 `refactor/multi-agent-backends`；main 仍指向已验收的 M1（7adc29f），不提前合入主线、不推送/发布。当时 AgentManager/LegacyPiFacade 尚未实施，后续 4.2 检查点见 §11；PiManager 的原策略和 outbox 仍待 4.3–4.9 逐项迁出。

### 入口、实例状态与显式生命周期

- `src/main/index.ts` 只负责 spi 身份/单实例锁、正确生命周期后的 userData/HOME/资源路径选择，异步加载生产装配后显式 create/start。secondary-instance 在服务加载期间暂存，随后交给所属 core；丢锁的次实例不加载服务或创建窗口/配置。
- `src/main/applicationCore.ts` 只运行时导入 Node path；对生产装配、Electron、Pi/remote 等都仅作类型引用或依赖注入，不反向导入 index。create 只复制环境/argv、冻结路径并验证绝对路径；不查询 app.getPath、不取锁、不读写目录/配置、不注册监听/IPC、不建窗口/进程/网络/后台计时器。
- start 才调用传入服务工厂并装配旧 API/窗口/服务；幂等，不创建第二套实例。所有 manager/remote/settings/update/文件锁/窗口/launch 等状态在实例作用域。dispose-before-start 无副作用；dispose 后不可重启，启动中途失败会清理已注册部分。
- dispose 停止本实例服务、清理 IPC/生命周期注册、remote 订阅、更新轮询/运行标记和延迟通知；迟到的 findPi/远程连接不能再新建 owner/窗口，已销毁实例的旧 handler 不能继续写入。窗口 close 异常仍尝试 destroy 并继续服务清理；最后窗口确认按“未销毁自有窗口”计数，不因 renderer 失效而绕过，亦不误操作另一实例的窗口。
- 该 dispose 仍沿用当前 PiManager 的关闭请求语义，**不据此声称所有 native writer 已排空/退出**；exit 后尾帧与 recover generation/退役通知问题没有在本轮偷偷修复，仍按 4.8 处理。

### 路径与生产服务装配

`src/main/applicationServices.ts` 由入口在选定身份/锁/userData 后加载；生产入口静态选择该工厂，无 env/CLI/配置/IPC 的任意服务或假后端加载入口。core 的 home/piSessions 仅是 GUI/旧 catalog 元数据，**不是 Pi 原生环境的权威来源**。评审已移除生产中默认传入 runtimeEnvironment 的行为：Pi 继续原样继承 HOME、USERPROFILE、PI_CODING_AGENT_DIR、PI_CODING_AGENT_SESSION_DIR，变量未设置时不合成，`~`/MSYS 等原始值交给 Pi 处理。runtimeEnvironment 仅保留为测试宿主显式服务工厂的沙箱注入参数，不修改父环境或持久化成 Agent 配置。

`config/legacyGuiConfig.ts` 增加无构造 I/O 的实例工厂，旧 piFinder 导出只作兼容；sessionScanner 不再在模块导入时捕获 Agent 目录，scanner/安全文件服务按显式根目录绑定。旧 layout/pinned/piPath/nodePath 与未知键格式不变，Node 路径仍来自旧字段。这里只为 4.1 提供实例注入，**没有完成第 5 阶段的新持久层/导入，也未将所有旧写入改成串行原子更新**。

### 正式构建与测试证据

构建显式产出 `out/main/applicationCore.js` 和 `applicationCore.dependencies.json`（静态依赖、相对源码、SHA-256）。当前 core 的传递运行时依赖只有 path，不包含 index 或生产服务装配；正式入口直接引用这份 core，服务 chunk 单独加载。测试宿主直接 import 正式 core，以及正式 index 实际引用的 service chunk，不重编译/篡改 core、不替换共享文件。

`npm run test:application-core` 在评审修正后有 **13 组**生命周期/隔离检查（另含下面的 4 组生产环境继承回归），内含单独子进程的 import/create 零调用/文件哨兵探针。两个临时实例使用独立注入的 Electron/IPC 服务，并共享模拟窗口类验证所有权：配置/未知键、旧布局/pin、历史扫描与安全变更、manager/会话、remote dataDir、窗口/IPC/订阅互不串；销毁 A 不影响 B。它是正式 core 的独立宿主证据，不冒充两套真实 Electron 全局 IPC 或多后端 GUI 集成。

原提交完整隔离基线 **26/26 命令通过**（含 typecheck、安全/隐私、正式 core 检查和 build）；真实 Pi 正式后端集成 **5 组通过**；真实源码入口 + Pi + loopback + 私有显示的旧 GUI/v2 smoke **13/13 组通过**。报告：

- `.pi/verification/multi-agent-baseline/2026-11-30T17-13-26-007Z/`
- `.pi/verification/pi-backend-native/2026-11-30T17-14-09-834Z/`
- `.pi/verification/pi-backend-smoke/2026-11-30T17-14-10-435Z/`

生产依赖图/产物仍排除 fixture 后端；旧 renderer、preload、Pi DTO、远程 v2 和桥接资源名未切换。已有 SSR useLayoutEffect 警告不变；仍未验收正式安装包/跨平台实机/真实模型或 Dev Tunnels。本检查点按用户要求创建独立本地 commit 供 review，不合 main、不推送/发布；下一项是 4.2 的统一 manager/facade，而不是提前启用新 GUI。

### 4.1 评审修正：生产继承环境，沙箱只在测试宿主选择

原提交从 GUI 路径推算 native HOME/Agent 目录后回写环境，是生产兼容性错误：Node resolve 不等同 Pi normalizePath，Windows 的 GUI home 也不一定是工具链希望继承的 HOME。修正后生产 core 不提供 runtimeEnvironment；测试确需两个 native 沙箱时，须在独立宿主的 createServices 工厂显式注入，不能让生产默认策略为测试让路。旧的构造参数断言已先复现错误，再改为默认缺失 + 测试显式 opt-in 两类回归。

新增 `scripts/pi-environment.test.cjs`：直接加载正式 core 和正式 index 实际引用的生产 service chunk，使用**未改动的生产服务工厂/真实 PiRuntime**启动自建的环境记录 RPC 子进程，比较其 HOME/USERPROFILE/Agent/session-dir 与父宿主一致。四种情形为 tilde、MSYS 原始路径、变量缺失、变量为空；HOME 与 USERPROFILE 故意不同，GUI 推算路径也故意不同。该证据是生产装配/实际 spawn 的透传验证，不是假的构造参数检查，也不冒称真实 Pi 或 Windows 路径规范化验收。真实 Pi/GUI 验收仍由独立 loopback smoke 完成。

修正后完整门禁通过：**26/26** 隔离基线命令（含 **13 组 core + 4 组生产子进程环境回归**）、**5 组**真实 Pi 后端集成、**13/13 组** GUI/v2 smoke。报告分别为 `.pi/verification/multi-agent-baseline/2026-11-30T18-02-23-652Z/`、`.pi/verification/pi-environment/2026-11-30T18-03-01-322Z/`、`.pi/verification/pi-backend-native/2026-11-30T18-03-06-811Z/`、`.pi/verification/pi-backend-smoke/2026-11-30T18-03-07-381Z/`；生产环境回归/原生报告哈希均与该 4.1 检查点的 main/core/service/backend 产物一致。四个原始路径案例在本机记录子进程验证，不宣称 Windows/macOS 实机、catalog 规范化或正式包验收。

**第 5 阶段已有问题（本轮未修）**：sPi 的目录推算目前仍不支持 Pi 的 ~ / Windows shell 路径规则，也未对齐 CLI 的 `--session-dir > PI_CODING_AGENT_SESSION_DIR > sessionDir 设置`选择（最终由当前 Pi 启动行为确定）。本机 getAgentDir 会调用 expandTildePath/normalizePath；session-dir 的环境/设置选择发生在 CLI，不能只看 config.getSessionsDir 的默认拼接。未来 Pi catalog 须统一 scan/list、离线改名/安全定位/trash 的权威根与布局，处理自定义根可能没有 encoded-cwd 子目录的情况，保留越界/别名/符号链接保护，不能靠覆盖 native 环境来“修正” GUI 误判。具体回归已登记 plan.md 5.6。

## 11. 第 4 阶段进行中：已完成 4.2 管理写路由检查点

### 单一管理入口，保留私有视图

- `src/main/agents/agentManager.ts`：实例级后端注册表与显式、穷尽的 **24 项语义写端口**。导入/构造无 I/O，不依赖 Pi/兼容层，不解释 provider、模型 key、locator 或原生回执；不提供任意 sendCommand。重复注册、缺失操作不覆盖已有绑定，绑定冻结且只导出白名单方法，注册时不调用 detect/createSession 或开启任务。
- `src/main/agents/backends/pi/managedOperations.ts`：过渡写适配器，继续调用同一个 PiManager 的原方法与各自门控。Pi 模型参数/opaque 选择映射留在这里；不新增进程、outbox、事件生产者、重试或可配置命令模板。
- `src/main/agents/compat/legacyPiFacade.ts`：旧写方法、后端直接交付/取消和 YOLO 设置统一走所属 manager 的同一绑定；旧读、pending/UI、上下文、模型列表、历史及事件仍来自 Pi 私有视图，不用标准投影反造 Pi DTO。注册绑定一致性在构造时检查；不暴露可变的 yolo policy 或任意 RPC。
- `applicationCore/applicationServices` 显式创建/注入 AgentManager；PiAgentBackend 仅注册一个 Pi owner，标准 PiBackendSession 也经同一 façade 写入。application dispose 遍历本实例已注册后端清理，一项失败仍尝试其他项；不影响另一 core，也不声称原生 writer 已全部排空。

这一步是**外部写路由/owner 接缝**，不是把 PiManager 搬个名字后冒充通用策略已完成。legacyPrompt、backend direct handoff 和 outbox submit 保持不同入口，不改成更宽松的提交函数；wrapper 同步返回原始结果，不新增 async/then、不序列化、不重试，保留同指令压缩/健康探测/恢复的 Promise 单飞与不确定交付语义。内部执行保护、自动答复、队列 drain/编辑仲裁、Stop/恢复、压缩条件仍由原 PiManager/YoloPolicy/ExtensionUi/MessageQueue 执行，下一步按 4.3–4.9 迁移。

**端口不是新的标准公开协议**：AgentManagedOperations 仅供可信装配与 Pi 兼容层使用，未知/私有回执不得直接序列化成标准 DTO，24 项白名单不得直接动态注册成 IPC/远程方法。旧 renderer/preload/Pi DTO/v2 未切换，没有新增 agent:* 或假后端加载入口。离线 catalog 文件 IO/新持久层仍留第 5 阶段，4.8 的 exit 尾帧与 recover 退役通知、5.6 的目录归一化登记均未顺带修复。

### 本轮回归与证据

- `npm run test:agent-manager`：**7 组**管理/façade 检查，另有 manager import/create 无 Pi/外部依赖探针；含非 Pi opaque 引用/模型/布尔选项、注册原子性/实例隔离、白名单/绑定、原 Promise/异常/receiver 不变、失败清理、全部 24 写映射、19 项旧读、私有视图与写路由区分。
- `npm run test:pi-backend`：**17 组**，新增显式共享 manager/真实生产适配器路径的写入计数、重复注册不建第二进程、旧 prompt vs 排队、标准/旧压缩共用一次原生 RPC。旧执行/UI/Stop/审批、ACK/原生队列、代码错误、文件变更和快照回归保持通过。
- `npm run test:application-core`：**13 组 core + 4 组实际记录子进程环境继承**。两个 core 的 manager/YOLO 隔离、无会话时的开关不启动后端、原路径/生命周期/迟到回调/关闭异常门禁均通过。环境报告现在记录全部 main JavaScript 与 core manifest 的 SHA-256，覆盖未来共享 chunk 拆分。
- 完整隔离基线 **27/27 命令**；正式产物 + 真实 Pi + loopback **5 组**；真实源码入口 + Pi + 私有显示的 GUI/v2 smoke **13/13 组**。native 检查另断言 façade/manager/registry 绑定同一正式后端；环境/native 报告哈希均与该 4.2 初始检查点的产物一致，生产 main 输出不含 fixture/测试宿主/激活标记。
- 首次全量运行发现旧 settings 测试宿主漏装 AgentManager；已让其使用真实 manager/façade/Pi 写适配器、仅模拟底层会话，再完整重跑通过，未向生产添加测试回退。现有 React SSR useLayoutEffect 警告保留。

4.2 初始检查点报告：

- `.pi/verification/multi-agent-baseline/2026-11-30T18-45-45-197Z/`
- `.pi/verification/pi-environment/2026-11-30T18-46-22-816Z/`
- `.pi/verification/pi-backend-native/2026-11-30T18-46-28-191Z/`
- `.pi/verification/pi-backend-smoke/2026-11-30T18-46-28-697Z/`

### 4.2 评审修正：区分公开模型 key 与私有 nativeSelection

采用评审的最小修正方案，**不在此处迁移模型映射表**：标准 AgentModelDescriptor.key 仍是不可逆哈希，由 PiBackendSession.models 解析到 provider/modelId；管理端口参数改名 nativeSelection，明确不是公开模型 key。Pi 私有编码函数改为 encodePiNativeModelSelection，格式为序列化的 [provider, modelId]，不作为新模型配置或持久数据。

- 私有端口对字符串类型、JSON、二元数组和两个字符串字段做校验。误传公开 key、非法 JSON/结构或非字符串时，只返回 invalid-request rejected Promise，不同步抛出 SyntaxError/TypeError，不回显输入，也不发 set_model。
- façade 捕获编码中的 BigInt/循环引用等失败，同样返回 invalid-request rejected Promise；含 undefined/null 的非法 tuple 不会写入原生 RPC。合法调用不加 async 包装，仍返回原 setModel Promise，原可用性门控/模型选择逻辑未改。
- 无 manager 时的 yolo:set 恢复直接调用 getYoloPolicy().setEnabled，不复制校验与文案；该工厂无 Pi 查找/启动行为。已有未知会话/无效布尔值/无启动副作用回归保持通过。
- shutdown():void 当前只服务同步 Pi 关闭请求；未来异步关闭已登记 4.7，第二个真实后端前必须改为 void | Promise<void>、allSettled 并更新全部等待者/清理调用者，覆盖异步失败和等待。此轮不扩大为异步清理改造，也不声称原生流已排空。façade/后端的 'pi' 字面量重复留到 9.5 删除过渡层时消除。

先由新增用例复现原同步 SyntaxError，再修复；修正后 **18 组 Pi 后端回归**、**7 组 manager/façade + import/create 依赖探针**、**13 组 core + 4 组生产环境继承**均通过。新增反例覆盖公开 key 错接、非法 JSON/结构/类型、BigInt/循环引用、非法 tuple，断言返回 Promise 且零模型变更；合法旧/标准选模仍可用，原 Promise 身份不变。正式真实 Pi 集成另使用当前公开模型 key 选择同一个临时 loopback 模型并核对 key 不变。

完整复跑通过：**27/27 基线命令、5 组正式产物真实 Pi 集成、13/13 GUI/v2 smoke**，环境/native 报告哈希与该 4.2 评审修正检查点产物一致；既有 SSR useLayoutEffect 警告保留。报告：

- `.pi/verification/multi-agent-baseline/2026-11-30T21-17-26-445Z/`
- `.pi/verification/pi-environment/2026-11-30T21-18-08-101Z/`
- `.pi/verification/pi-backend-native/2026-11-30T21-18-14-346Z/`
- `.pi/verification/pi-backend-smoke/2026-11-30T21-18-14-927Z/`

仍仅在 `refactor/multi-agent-backends`；本检查点按用户要求将评审修正 amend 到原 4.2 commit；不合 main、不推送/发布。标准多后端 GUI、正式安装包/asar/unpacked/npm 以及 Windows/macOS 实机、真实外部模型/Dev Tunnels 均未验收。4.2 检查点时下一项为 4.3，当前落实与后续边界见 §12。

## 12. 第 4 阶段进行中：已完成 4.3 独立安全路径

### 状态与决策分开

- `agents/executionGuard.ts` 保存 ready、held、单调 generation 和并发 Stop 引用计数；状态读取为副本，关闭/重开不复用旧 generation。Stop release 与发起时的状态对象绑定、单次生效，旧 release 不能降低新 generation 的 Stop 计数；Stop 进行中的 agent_start 不能解开 hold。
- `agents/yoloAutomation.ts` 只保存会话级 enabled，不拥有执行许可/权限规则。`pi/yolo.ts` 组合两个组件，保留原构造/订阅/旧方法及仅 enabled/ready 的快照格式，不读写 spi-permissions.json 或 Agent 配置。
- `agents/agentSafety.ts` 定义三个独立实时事实门控，由同一个 **AgentManager** 协调、生产 Pi 后端显式注入到其 native owner。canExecuteNative 复验 owner/generation/退出、closing/deleting/recovering、unresponsive/exited、ready、活 UI、Stop/held，并校验输入/大小，校验后再读事实；不把 YOLO off 当作执行 deny。
- canAnswerInteraction 保留存在/当前 owner、过渡、健康、活 UI、ready、正在 Stop 条件，但**不借用 held/enabled**；Stop 请求结束后新普通询问仍可人工答复。canAutoAnswerTool 额外要求 enabled 且未 held，不能因 YOLO 开启就回答普通反馈。内部拒绝原因新增 automation-disabled，不混作执行拒绝。
- Pi bridge 的 ctx.hasUI 与 signal 在等待前/后的检查原样保留；上述门控不是 OS 沙箱、也不拦截扩展任意后台进程。

### 实际写入前再验，不反向造事件

在这三条门控路径中，`PiManager` 提供该 native owner 的实时事实及最终写入；活 UI 回调先执行，随后再采集本地 guard/生命周期事实，避免回调重入使刚读取的状态过期。Bridge Allow/deny 写入前检查当前 lease/实际 stream；人工/自动答复在序列化后再次读各自门控，自动答复最后再查 enabled；不得把答复送入替换后的 runtime。取消/超时可尽力取消当前 owner 的询问，但不向旧/死流或新 generation 写入旧响应。

`ExtensionUi` 的 pending 增加内部 runtime/generation lease，仅主进程持有，不进入 request、getPending/snapshot、聊天或远程事件。格式识别、单次 ID 仲裁、超时/审计仍是原 Pi 兼容实现；没有在此伪装成 4.7 的通用 InteractionManager。普通 select/confirm/input/editor 与 compatibility-only permission-modes 格式行为保持，不增加永久允许/项目规则或自动回复登录/计划确认。

Stop 先增加 guard 计数/hold，再发布 outbox paused，之后仍是 clear_queue → 取消交互 → abort；finally 只释放自己的引用，**不将 ACK 当作工具已停止**，不自动恢复暂停队列。健康失败先存入拒绝状态，再冻结/通知队列和取消询问，堵住同步观察者在失败通知过程中答 Allow 的窗口。

### 回归和边界

- `test:agent-manager`：7 组原管理/façade + **7 组独立安全矩阵**，另有 manager/guard/automation import/create 无 Pi、进程、Electron、文件、定时器或网络依赖探针。覆盖 B.2 各初始条件、YOLO off/held 与人工反馈区别、generation、并发/旧 Stop release、输入边界/序列化重入、重新读取事实和关闭开关。
- `test:extension-ui`：**28 组**，新增 Pi 实际路径的逐条件拒绝、runtime/generation lease、最终写入时状态/开关变化、Stop/健康失败通知同步重入、lease 不进快照；原有单次审批/超时/手工反馈/失败审计保持通过。
- `test:pi-backend`：**18 组**，显式记录生产 Pi owner 对同一 manager 的 native/manual/auto 三种调用，确认不是只测了纯 helper；其余模型/ACK/队列/文件变更回归保持通过。
- 完整隔离基线 **27/27**；正式 core **13 组 + 4 组实际子进程环境继承**；正式后端 + 真实 Pi + loopback **5 组**；真实源码入口 + Pi + 私有显示 GUI/v2 smoke **13/13 组**。该 4.3 初始检查点的环境/native 报告产物哈希一致，生产 main 输出不含 fixture/测试宿主/激活标记；原 SSR useLayoutEffect 警告未抑制。

报告：

- `.pi/verification/multi-agent-baseline/2026-11-30T22-40-44-700Z/`
- `.pi/verification/pi-environment/2026-11-30T22-41-25-032Z/`
- `.pi/verification/pi-backend-native/2026-11-30T22-41-30-713Z/`
- `.pi/verification/pi-backend-smoke/2026-11-30T22-41-31-256Z/`

**已知且用户确认接受的既有差异，未改动**：旧 IPC/v2 的非字符串 provider/modelId 会先于 PiManager 的压缩/恢复/存在检查，以 invalid-request（英文 The request does not match the current session contract.）拒绝；不再交给 Pi 报错。旧 renderer 只传字符串，正常使用不受影响。

本轮仅完成 4.3；4.4 独立 submit/deliver/compact 策略、4.5 队列迁移、4.6 能力协商、4.7 通用交互/异步清理、4.8 Stop/健康/恢复全流程（特别是 exit 尾帧、标准会话显式退役通知）、4.9 压缩整体迁移均仍待完成。4.3 的 currentLease 仍包含 hasExited 写门控，4.8 必须把“可读尾流”与“可执行/答复”分开，不能拿该谓词继续丢尾帧。模型/provider/密钥配置、旧 renderer/preload/DTO/v2/活动数据格式与安装身份未切换，也未验收正式包/Windows/macOS 实机/真实外部模型/Dev Tunnels。

### 4.3 评审修正：最终门控拒绝不消费询问

原实现把“准备发送时的门控拒绝”与“已尝试写入失败”混为 failed 并删除 pending，可能让一个尚可回答的 Pi 询问丢失。新增回归先复现 pending 变为 0，再将路径拆为 **准备 → 单次消费 → 实际写入**：

- Pi 的 prepareResponse 在消费 pending 前完成序列化/最终门控；暂时拒绝返回 null，保留 pending、原计时器及 ID，不记 recent、不发 failed。自动答复被拒会按原请求显示人工卡片，人工答复被拒向调用方报错；之后可手动回答。旧 renderer 本就只在 IPC 成功后标已答，未改 renderer/DTO/v2。
- 准备过程中预留该询问，禁止第二个答复者；重入取消/到期优先于正向答复，forget 之后不得重新发布幽灵询问。准备结束再检查 deadline，避免慢回调跨过过期边界后仍允许。
- 准备通过后才单次消费，再执行绑定 stream 的同步写入；剩下的 owner/stream 不可用或不确定 I/O 失败继续消费并记 failed，绝不重试可能已送达的答复。取消、超时、重入、单次审计和原有真正写失败语义均有反例。
- admission 改为允许名单：lifecycle 仅 opening/open，health 仅 healthy 或明确允许的启动期 undefined；connecting/recovering/未知或将来新增状态默认拒绝，不再由拒绝名单漏放行。启动期缺失 health 仍可保留 Pi 原 ready 语义，不借用压缩的严格 healthy 规则。
- YoloPolicy 的 canAutoAllowExtension/allowsExecution 已标注 deprecated、仅兼容测试，明确其合成事实不含实际 UI/生命周期/transport；生产保持经 manager 的完整事实门控，9.5 删除过渡代码时清理。
- 五个 4.3 测试宿主共用缓存的 source-module-loader：同一 mock 环境内按规范路径复用模块，在执行前注册以支持 CommonJS 循环导入，加载失败清除缓存；不同 mock 对象是明确隔离的上下文，不跨环境共享类身份。它仅编译单测源模块，正式 core/产物测试仍直接加载构建文件，不被该工具替换。

**明确的保守取舍（本轮未改）**：若一轮 agent_start 恰好发生在 Stop 引用尚未归零时，该轮不会解除 held；即使随后 Stop 请求结束，该轮工具也继续被拒，直到 Stop 后下一次 agent_start。不自动补执行之前被拒的工具。

验证：**31 组 Pi 交互**（含拒绝后人工重试/手动 Block、保留原超时、取消/过期/forget 抢占、单次发送与不确定 I/O 不重放）、**4 组加载器**（类身份、循环依赖、mock 隔离、失败重载）、原有 **7 组管理/façade + 7 组安全矩阵 + import/create 探针**均通过。完整 **27/27 基线命令、5 组真实 Pi 集成、13/13 GUI/v2 smoke**通过，13 core + 4 实际子进程环境继承继续通过。该 4.3 评审修正检查点环境/native 哈希一致，生产 main 不含 fixture/测试加载器/激活标记；仅保留既有 SSR useLayoutEffect 警告。

报告：

- `.pi/verification/multi-agent-baseline/2026-11-30T23-29-35-960Z/`
- `.pi/verification/pi-environment/2026-11-30T23-30-19-928Z/`
- `.pi/verification/pi-backend-native/2026-11-30T23-30-25-349Z/`
- `.pi/verification/pi-backend-smoke/2026-11-30T23-30-25-884Z/`

仅在 `refactor/multi-agent-backends`；本检查点按用户要求将评审修正 amend 到原 4.3 commit，不合 main、不推送/发布。仍不声称 4.7 的通用 InteractionManager 或 4.8 的尾帧/标准会话恢复退役已完成。4.3 检查点时下一项为 4.4，当前落实见 §13。

## 13. 第 4 阶段进行中：已完成 4.4 独立操作准入

`src/main/agents/agentOperationPolicies.ts` 新增 **11 项纯操作策略**，同一个 AgentManager 分别协调；PiManager 构造 owner/generation、本地生命周期/健康/guard 事实，只在对应操作需要时查询活 UI，压缩使用只读 pending 标志而不克隆整个询问/图片队列。通用层不解释 Pi DTO、模型/provider、locator 或原生命令，不增加 native 探针或模型任务。

### 不可合并的准入差异

| 操作 | 保留的独立条件/边界 |
| --- | --- |
| canSubmitMessage | 存在/当前 owner/非 closing、ready、活 UI、非 deleting/recovering；只排除 unresponsive/exited，**不是严格 healthy**。忙、压缩、已有 pending 可接收排队 |
| canDeliverQueuedMessage | 实际 prompt 前查存在/当前 owner/非 closing/活 UI；暂停、忙闲、队首、编辑、epoch 仍归 Queue，不借用提交条件 |
| canStartCompaction | 只用于新申请，严格 B.5：未退出/无过渡/无另一手动 reservation、非 shutdown、ready/UI/healthy；无 running/Stop/命名/待答/待发送（暂停或编辑项也算） |
| canSendLegacyPrompt | 原旧立即交付：存在/当前 owner、非手动 compact/recover/delete、healthy；不悄悄加 ready/UI/Stop/closing 条件，也不降级成 submit |
| canHandoffBackendMessage | 后端直接交付的 ready/UI/Stop/shutdown 附加检查，加上独立的旧严格交付条件；图片/内容验证及 UI 回调后再验，不共用宽松 submit |
| canSelectModel / canSetSessionOption | 存在/当前 owner，拒绝手动 compact/recover；不附加提交/执行健康与活 UI 条件。原生自身仍可拒绝命令 |
| canRenameSession | 存在/当前 owner，拒绝 recover/delete/close；不因手动压缩/无 UI 而一并禁用 |
| canSuggestSessionName | 存在/当前 owner，拒绝手动压缩、过渡、shutdown；原生状态读到 streaming/compacting 仍拒绝，get_commands 等待后复验同一准入/owner |
| canGetContextUsage | 存在/当前 owner、未退出、非 close/recover；保持单飞/缓存与只读 RPC，不附加健康/UI/压缩条件 |
| canResumePendingMessages | 存在/当前 owner、非 recover、严格 healthy；仍由 Queue 处理原 paused/busy/waiting，不能改用提交或执行条件 |

手动压缩 reservation 与原生压缩类型分开：GUI 手动 reservation、已观测原生手动/未知压缩阻止 priority 直接交付；**活跃 run 的原生自动压缩允许 prompt + streamingBehavior:steer 进入 Pi 原生 steering 队列，压缩后在同一个 run 续跑消费，不降级为 agent_settled 之后的普通消息**。原生消息是否已接受仍以 RPC 为准，拒绝/不确定不自动重放。不能注入的手动/未知情况保留同一 GUI outbox。已接受的非法模型 tuple 在 native 检查之前返回英文 invalid-request 的差异保持不变。

### await、通知与实际 handoff 边界

- Queue 保留原 FIFO/优先级、revision、nonce、容量和不确定交付机制；这里只补 4.4 所需复验。状态读取后重新检查原队列、paused/busy、当前头和 settled epoch；epoch 已变则重新只读探测，不拿旧 idle/busy 快照直接交付。
- 将 item 标成 dispatching 后，发布通知可能同步暂停/冻结/关闭队列，故再次验证原 dispatch；manager 的活 UI 回调后，再由该队列传入的 canHandoff 检查原队列/头/revision/epoch。被 freeze/close 的旧 drain 不向当前进程写 prompt。
- priority 在 get_state 后和验证内容/活 UI 回调后重新验证准入、owner/generation 与手动 reservation；已验证的活跃 run 原生自动压缩保留 steer，晚到的原生手动/未知压缩阻止直接交付，不用提交时的旧决定。原生自动压缩事件缺失但快照显示 run 活跃时，也保留 Pi 的 native steering 语义。
- 压缩仍先校验指令并处理同指令合并/异指令冲突，再对新申请做严格准入；先 block 再 get_state，锁后新消息可排队，不能为自己 reservation 或这些新项重复拒绝已获准压缩。state/history 等待后、最终刷新和 wake 前复验原 owner/generation，旧结果不覆盖新状态、不唤醒新 generation。

上述并非 4.5 的通用队列迁移或 4.9 的压缩全流程提取；生命周期 close/Stop/check/recover/delete 编排仍按 4.8 后续处理。manager 在这些路径协调的是独立判定函数，原生事实与 RPC/队列操作仍在 Pi owner，不冒称已得到完整的后端无关调度器。

### 本轮证据

- **8 组策略矩阵**：B.4/B.5 各条件独立断言，含每项必须忽略的正例，防止统一 sessionAvailable、strictly-healthy 或借用执行门控。
- **25 组 Pi 后端/转换回归**：记录全部 11 策略均经注入的同一 manager；原生新压缩初始拒绝零 RPC，native state 拒绝仅 get_state、零 compact/prompt；其他可选操作、priority、队列 UI 同步重入、命名/上下文/压缩换代和单飞保持通过。
- **11 组 corpus**：新增 await 期间编辑/更新/取消/换队首/暂停/冻结/关闭、epoch 变更重读状态和 dispatch 通知重入三组；原 ACK started/queued/handled、原生 UI/流式转换不变。
- 原 **7 manager/façade、7 safety、4 loader/依赖探针**、**31 组 Pi 交互**以及上下文/健康/旧设置等继续通过。最终完整隔离基线 **27/27 命令**，正式 core **13 组 + 4 实际子进程环境继承**，正式后端 + 真实 Pi + loopback **5 组**，私有显示 GUI/v2 smoke **13/13 组**全通过。首次自动压缩反例的 FakePi 将旧快照也送给后发探测，已修为只延迟首个在途查询后完整重跑，未为测试放宽生产门控。

最终报告：

- `.pi/verification/multi-agent-baseline/2026-12-01T00-18-06-502Z/`
- `.pi/verification/pi-environment/2026-12-01T00-18-49-218Z/`
- `.pi/verification/pi-backend-native/2026-12-01T00-18-55-371Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T00-18-55-937Z/`

该初始 4.4 检查点的环境/native 报告 SHA-256 与其产物一致，生产 main 排除 fixture/测试宿主/激活标记；原 React SSR useLayoutEffect 警告未抑制。旧 GUI/preload/Pi DTO/v2、活动数据格式与安装身份未切换，不改模型/provider/密钥/权限配置。4.7 异步清理、4.8 退出尾帧与标准恢复退役通知、5.6 catalog 目录对齐仍未完成；正式安装包/跨平台实机/真实外部模型/Dev Tunnels 未验收。

### 4.4 评审修正：恢复原生自动压缩中的同轮 steer

评审确认 4.4 的独立准入检查点可接受，但初始版本将所有原生压缩都退到 GUI outbox，造成活跃 run 自动压缩期间的 steer 等到该 run 结束、再作为普通消息发送。这不是 Pi 必须的限制，是本次过度保守的行为退化，已修正，而不是只给降级补说明。

**版本更正：本轮实际默认选择的 Pi 为 1.7.0，并与保留的 1.5.0 对照，不能把旧 1.5.0 目录称为当前安装。** 自动解析证明 PATH launcher 与 managed 入口指向同一 wrapper，current-version、所选 package.version 和 launcher --version 均为 1.7.0；默认 GUI profile 未设置 piPath/nodePath 覆盖。1.7.0 的 prompt() 在手动 compaction/branch-summary controller 活跃时拒绝普通 prompt（1.5.0 的该检查仅含手动 compaction）；两版自动压缩使用其他 controller，保持 session.isStreaming（整个 run/post-run continuation），所以 `prompt(streamingBehavior:'steer')` 可返回 queued、进入原生 steering。压缩后 `_startRun`/post-run 循环检查队列并继续，最后才 agent_settled。此结论针对旧 GUI 实际使用的 prompt+steer，不与独立 steer RPC 混淆；当前版本证据及复现入口见下面的“证据版本与可复现性更正”。

- 修正将 observedCompactions 从 Set 改为手动/自动/未知类型观测：threshold/overflow 识别自动；手动 reservation 和已知手动/未知原生压缩仍保守阻挡。自动压缩的活跃 run 可直接交给 Pi，包括 compaction_start 晚到或缺失但快照仍显示活跃 run 的情况；queued 后 GUI 不保留第二份待发送项、不在 compaction_end/settled 重发，owner/UI/健康/验证后重查保留。
- checkSession 只在同一 owner/generation、活动 revision 未改变、管道仍可写且快照明确 isCompacting===false 时校准清标志；缺失字段不当 false，不清新事件/换代产生的标志。先清理再发布健康快照，避免发布观察者同步产生的新 compaction_start 被覆盖。不自动 resume paused 队列。
- 小问题留界：4.5 必须区分确定未写出与写入后未知结果。当前准入/canHandoff 抛错仍可能保留为 failed/交付未确认；内容不丢，但状态过于保守，本轮不扩大为队列结果协议改造。
- 同步获取 owner 后立即检查（模型/选项/改名/resume/上下文首次检查）的 current 在正常生产调用中主要是防御性契约，纯矩阵不等于验证到真实竞态。跨 await 的检查有实际换代意义；队列交付在捕获 owner 后经过 hasUi 回调，所以其同步重入反例并非恒真检查。

先由更新的反例复现自动压缩错误退入 outbox，再验证恢复：**28 组 Pi 后端回归**包含 threshold/overflow、事件晚到/缺失、原生 queued 不重放、手动/未知继续等待、丢 end 校准以及未知/迟到/换代/发布重入不误清标志。原方法级探针调用了保留目录中的 1.5.0 modular/CLI bundle 实际 AgentSession 方法及 Agent 队列，两者均 queued、手动压缩拒绝、模型调用 0；**它只能证明旧版对照，不能证明当时 sPi 实际选择的版本**。当前 1.7.0 已用仓库内可复现脚本重新验证。方法级探针使用合成 run/controller 和输入 hook，**不是完整 CLI 溢出压缩端到端测试**，不夸大真实场景覆盖。

修正完整复跑：**27/27 基线、5 组正式产物真实 Pi 集成、13/13 GUI/v2 smoke**通过，13 core + 4 生产环境继承、8 组策略矩阵及原安全/交互/corpus 继续通过。环境/native 报告哈希与该 4.4 修正检查点的产物一致，原 SSR 警告保留。报告：

- `.pi/verification/multi-agent-baseline/2026-12-01T01-41-51-641Z/`
- `.pi/verification/pi-environment/2026-12-01T01-42-29-471Z/`
- `.pi/verification/pi-backend-native/2026-12-01T01-42-34-627Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T01-42-35-165Z/`
- `.pi/verification/pi-steer-compaction/2026-12-01T01-46-48-002Z/`（保留 Pi 1.5.0 的历史方法级对照，不是当前选择版本的证据；原 JSON/哈希不改写）

### 证据版本与可复现性更正

原一次性探针固定到了 1.5.0，并且脚本未入仓库；“当前安装版”的表述不成立。旧报告保留原版本/文件哈希，只作历史对照，不能把它的 version 改成 1.7.0。早期 native/GUI 报告未记录 launcher/package 版本，也不能从“Pi 1.5 edits 格式”等文案追认实际启动版本；通过结果与版本溯源是不同证据。

新增可执行入口：

```sh
# 默认自动解析当前默认 sPi profile 的 piPath/nodePath；无有效覆盖时使用 PATH。
npm run probe:pi-steer-compaction
# 显式选择保留版本对照；默认目标仍是自动解析出的当前 launcher。
npm run probe:pi-steer-compaction -- --compare-version 1.5.0
# 有自定义 Electron userData/启动参数时，必须明确指定对应 profile。
npm run probe:pi-steer-compaction -- --user-data-dir /path/to/spi-profile
# 解析器单测只使用临时合成安装，不要求本机安装 Pi。
npm run test:pi-steer-compaction-probe
```

- `scripts/pi-steer-compaction-probe.cjs` 只读默认/显式 userData 的 piPath/nodePath，不调用会 mkdir 的 GUI 配置工厂、不输出其他配置字段；可用 --launcher/--node 明确覆盖并记录来源。复用生产 discovery/invocation 的非交互选择与 Node 校验，禁止读取真实 login profiles；PATH 找不到时失败并要求显式入口，不猜旧 release。不把默认 profile 推断成任意正在运行的自定义 profile。
- `scripts/fixtures/pi-probe-resolver.cjs` 从所选 JS 入口或已证明的 managed wrapper/metadata/current-version/release executable 关系确定 package，校验 launcher --version 与 package/current 一致；显式旧 JS 入口不会错误跟随全局 current。未知 wrapper/版本不一致/期间切换即失败，没有旧版 fallback。
- CLI 的模块从实际入口的 import/require/createRequire 依赖图解析，查找 AgentSession 导出，**不固定 chunk 名**；1.7.0 的 cli.js → cli-runtime.js 路径也覆盖。不会 import 执行 main 的 CLI 入口/runtime，只在隔离 worker 导入定义模块。报告包含所选 launcher/真实路径、当前与对照版本、Node/TypeScript、模块及 CLI 图 SHA-256、探针脚本哈希；自建 preload 还直接记录 --version 实际执行的 Node CLI 入口，必须匹配解析包入口，结束时复验输入未变化。
- `scripts/fixtures/pi-steer-compaction-worker.mjs` 调用对应版本真实方法/实际 Agent 队列，初始化合成 run/controller/preflight/input-hook 字段并检查私有方法结构；失败不替换成 mock 方法冒充通过。每次仅在临时 HOME/Agent/XDG/AppData 下运行，不继承 provider 凭据。launcher --version 使用自建 Node preload 去掉 managed maintenance 根，避免上游在 version 之前清理真实 staging；不修改 launcher 或安装文件。Windows 的只读维护隔离未验证，脚本明确拒绝该平台，本机 Linux 已验证。

本轮命令自动选中 **1.7.0**，显式对照 **1.5.0**；两者 modular/当前 CLI 图实现均 auto=queued、native queue=1、post-run wants continuation=true、manual=rejected、modelCalls=0。当前证据：`.pi/verification/pi-steer-compaction/2026-12-01T03-59-09-730Z/`。新增 **4 组解析器单测**覆盖动态 current、直接旧入口、未知 wrapper/版本冲突、CLI chunk 改名/启动隔离、只读配置/脱敏；已加入确定性基线，**28/28 命令通过**：`.pi/verification/multi-agent-baseline/2026-12-01T03-59-12-913Z/`。本轮未重跑真实 Pi/GUI smoke，不给旧 5/13 报告补猜版本，也不把本方法探针冒充实际溢出压缩端到端。

4.4 行为修正此前已按用户要求 amend；本次仅证据脚本/测试/文档更正，按“把探针脚本提交到仓库”的要求创建独立本地提交，不修改生产源码、不改写 4.4 commit。仅在 `refactor/multi-agent-backends`，不合 main、不推送/发布。该检查点的下一项为 4.5，当前落实见 §14。

## 14. 第 4 阶段进行中：已完成 4.5 通用 outbox

### 一份内核、一份状态、manager 所有权

`src/main/agents/messageQueue.ts` 是传输无关的可编辑 outbox 内核，只接收标准 Agent 内容/图片、不透明 runtime ID、busy/activeRun 状态和语义投递结果，不导入 Pi/provider/transport DTO，不解释 locator。AgentManager 为每个 backend 唯一创建并持有该 outbox，提供同一引用给正式 Pi owner；不同 backend/manager 的相同不透明 ID 不共享队列。host 清理会清除自有 outbox，旧 lease 因此不可再提交。

PiManager 仍负责原生状态映射、最终活 UI/owner 准入及 native RPC，但不再创建生产专用队列内核；正式 PiAgentBackend 显式注入 manager factory。正式产物/源图和 native 集成都断言 manager 与兼容视图指向同一个中立 outbox。独立旧 PiManager 单测宿主可使用其单实例默认内核，不是新增配置/CLI/env 后端加载入口。

`backends/pi/outbox.ts` 只处理 Pi state、原生 ACK 与旧快照格式；内部失败码 delivery-uncertain 映射回旧中文提示，旧 renderer/preload/Pi DTO/v2 不变。原 `pi/messageQueue.ts` 是旧源码单测曾使用的薄兼容包装，没有第二个状态机/validator，**正式生产依赖图不包含它**。它在调用旧 deliver 回调前即 commit，与正式 Pi 在实际写入点提交的语义不同；4.6 评审后当前测试宿主也已不再加载它，仅留待阶段 9.5 清理。通用层可直接返回代码化快照；旧 Pi 调用通过私有转换，不把 TS 类型当作原生数据过滤器。

### 明确投递提交点，不混淆已知未发与不确定

- 每次 dispatch 都有只读可用性检查和单次 commit 的 handoff lease；adapter 必须在**首次可能写入前、同步且紧邻写入** commit，不得在 commit 与写入之间再等待/运行可改变准入的预处理。Pi 在构造字段、活 UI/owner/原队列/stream 检查后才 commit。
- commit 前拒绝或投递回调抛错归 not-sent，保留 pending/文本/附件/ID/receipt，无 delivery-uncertain、不触发投递故障探测。准入（owner/UI/管道）拒绝或未注明原因时暂停，等待明确 Resume/用户动作；若明确为 queue-state 且原 lease 确实因队列自身状态失效，则复用通知后复查的回退：不额外暂停，busy 等既有 settled/wake，epoch 已变且当前 idle 则重新读状态；已存在的显式 pause 不解除。虚报 queue-state 但 lease 仍有效时保守暂停，避免自动空转。
- commit 后抛错/不确定，或“已 commit 却说未发”“未 commit 却声称已接受”等矛盾回执：保留 failed/paused，仅固定 delivery-uncertain 分类，不存 provider/回调错误正文；不得因 Resume、状态探测、resync 或迟到 ACK 自动重放。
- freeze 会脱离旧 drain：未 commit 的 dispatch 确定不能再发送，保留 pending；已 commit 的 dispatch 视为可能送达，保留 failed。旧 lease.commit 失败，旧 state/accepted ACK 不删除新队列项、不释放新 dispatch。close/reopen 同 runtime ID 也隔离。
- started/queued 不等于任务完成，仍等待权威 settled/已有校准；handled 可继续 drain。旧 Pi 的成功 RPC 可能没有 disposition，由 Pi 适配器显式标为内部 acknowledged 并按原逻辑只读校准，**不是捏造 handled/settled，也不是公共后端新增的成功结果**。

### 保留的编辑、去重、容量与 Native steering 边界

FIFO、每个新 priority 插到未执行部分最前而不挤走 dispatching 头、paused/busy/waiting/activeRun、settled epoch、revision 检查的 editing 租约、附件/快照克隆保持原义。派发中的项不可编辑/取消；验证后再取 revision，旧 revision 或已关闭队列不能覆盖更新。提交 nonce 的 payload hash 与 **1024 条有界 receipt 窗口**保持，窗口内已交付/取消/冻结的 nonce 不重复入队，改变文本/附件/priority 不能复用；不冒充跨重开/跨进程的永久去重。

容量仍为每会话 50 项、32 MiB 聚合内容（文本按 UTF-8 字节、图片按原 base64 长度）、单条文本 1 Mi 字符/最多 20 图片及原格式校验；失败的提交/更新不污染 receipt/revision。编辑 lease 和 paused 项不因恢复/压缩结束被隐式交付。通知与诊断回调异常不使状态机卡在 dispatching，不把任意错误正文写入快照。

**原生 queue 与 editable outbox 继续分离**：已有 Pi 原生直接 steer/自动压缩中 queued 的选择与原生实际返回内容仍归 Pi 路由，已被原生接收的消息不复制为第二个 GUI 可编辑/可重发项。4.5 的 FIFO/revision/nonce/容量机制描述的是可编辑 outbox；没有把只读 native queue 伪装成该队列，也没有更改压缩中的同轮 steer 修正。

### 本轮验证和证据

- `test:agent-manager` 增加 **13 组通用 outbox 所有权/协议检查**：非 Pi opaque ID、多 backend/实例隔离、FIFO/priority/commit、编辑/附件/clone、nonce/LRU、项数/字节/图片限制、known-not-sent、异常/矛盾 ACK、commit 前后 freeze、旧 ACK/close-reopen、legacy ACK 二次校准迟到不得改变新快照版本、通知/诊断异常和三种 ACK/内部 acknowledged。
- 当时原 **24 组 workspace/outbox**、**11 corpus**、**31 组 Pi 交互**继续通过。覆盖更正：workspace 的 24 项包含 **14 个通过旧 `pi/messageQueue.ts` 兼容包装的队列用例 + 10 个 UI/状态用例**，corpus 中另有 4 个队列用例也使用该包装；这些结果**不能证明生产路径的首次写入 commit 边界**。当时改用缓存 loader 并未消除这一差异；当前测试迁移及新增边界覆盖见 §15 评审修正。
- **28 组 Pi 后端回归**新增检查 manager.getOutbox 与正式兼容 owner 引用相等；最终 UI 同步暂停/冻结/关闭/换代拒绝，零 prompt、仅原必要 get_state、pending/paused 无错误，不额外做健康探测。原 health/recovery/压缩/图片/native queue/model 错误及自动压缩 steer 不回退。
- 最终完整隔离基线 **28/28 命令通过**，正式 core **13 组 + 4 组实际子进程环境继承**，正式后端产物 + 真实 Pi + loopback **5 组**，私有显示 GUI/v2 smoke **13/13 组**。native 测试也断言唯一 outbox 引用；标题改用 edit-array 格式描述，不从格式名推断进程 Pi 版本。

报告：

- `.pi/verification/multi-agent-baseline/2026-12-01T05-48-06-086Z/`
- `.pi/verification/pi-environment/2026-12-01T05-48-45-097Z/`
- `.pi/verification/pi-backend-native/2026-12-01T05-48-50-354Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T05-48-50-913Z/`
- `.pi/verification/pi-steer-compaction/2026-12-01T05-41-55-050Z/`（本轮自动选择 Pi 1.7.0、显式对照 1.5.0，方法级 0 模型调用；不是完整 overflow E2E，也不补猜旧报告的每 PID 版本）

该 4.5 初始检查点的环境/native 报告哈希与其产物一致；源图确认通用队列被生产使用、旧 Pi 测试包装及 fixtures 不入生产图，main 输出无测试加载器/fixture/激活标记。仍有原 React SSR useLayoutEffect 警告，未抑制。未改变 Agent 模型/provider/密钥/权限配置、活动旧数据和安装身份，未声称标准 GUI 或正式安装包/跨平台实机/真实外部模型/Dev Tunnels 已验收。

### 4.5 评审修正：拒绝原因与注册资源原子性

初始版本在通知后复查与进入 deliver 后才失去队列 lease 的处理不一致。内部 not-sent 结果现区分 admission 与 queue-state：两条队列自身失效路径共用 pending 回退，不把 busy/settled 改变强制变成需要用户 Resume 的暂停；原明确 pause/冻结/关闭仍按自身状态处理。只有确实发生 lease 失效才允许走自动等待/重读路径，防止错误 adapter 反复报告 queue-state 形成空转。无活 UI/关闭/管道不可用等准入拒绝保持保守暂停，不改变已 commit 的不确定结果和禁止重放规则。

outbox 仍先于注册创建，但现在注册失败会关闭本次尚无 writer 的 native 容器并解除其 Yolo 订阅，再按引用移除**未注册**的本次 outbox；不得移除已注册/引用不同的资源。factory 创建失败也解除已建立的本次订阅，而不会删除 factory 原本持有的 outbox。正常 shutdown 一并解除该订阅，重复 cleanup 幂等。此修正不改变 4.7 尚待实施的异步关闭协议。

新回归先复现“注册失败后仍可取得 orphan outbox”，再验证同 manager 重建成功、零额外 writer、原资源/订阅保护；同时对比通知前后和 deliver 内部 busy/settled/pause 调度，确认无需 Resume 的路径一致，显式 pause 仍需 Resume，伪 queue-state 不循环。crypto 导入隔离没有进一步放宽：仅允许导入绑定，导入/构造时调用 createHash/randomUUID 的陷阱继续生效。

修正后 **16 组通用 outbox**、**31 组 Pi 后端/转换**、原 manager/safety/策略/loader/corpus 等检查全部通过；完整 **28/28 基线、5 组正式产物真实 Pi 集成、13/13 GUI/v2 smoke**通过，13 core + 4 实际环境继承保持通过。环境/native 报告哈希匹配当前产物，生产输出无 fixture/测试加载器/激活标记；仅保留原 SSR useLayoutEffect 警告。

- `.pi/verification/multi-agent-baseline/2026-12-01T17-01-05-206Z/`
- `.pi/verification/pi-environment/2026-12-01T17-01-47-229Z/`
- `.pi/verification/pi-backend-native/2026-12-01T17-01-52-811Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T17-01-53-359Z/`

只在 `refactor/multi-agent-backends`，本检查点按用户要求将评审修正 amend 到原 4.5 commit，不合 main、不推送/发布。该检查点的下一项 4.6 现见 §15；4.7 通用交互/异步清理、4.8 尾流/恢复退役、4.9 完整压缩编排仍未完成。

## 15. 第 4 阶段进行中：已完成 4.6 能力范围与 YOLO 策略

### 实现及保留边界

- `agents/executionCapabilities.ts` 提供不依赖 Pi/RPC 的 capability policy。可信 host 绑定 backend/session、所需 hook 及各生命周期 scope；不是由 IPC 调用者或原生询问自报。声明须有已知等级、匹配 scope、证据字段和所需 hook 覆盖；证据标签是已评审能力声明，不是运行时认证扩展来源或重新执行集成测试。
- `AgentManager` 协调任务 capability 准入、YOLO 开启资格与当前询问的一次性动作选择。已验证范围的 `partial` 不被一律禁用；scope 不匹配、畸形/未知安全 gate 拒绝任务，不可用知情确认覆盖。one-shot 未知/不支持只禁用自动答复；模型等可选能力不参与执行保护判定。
- Pi 仍声明 **partial：permission-modes 兼容 select 的单次 Allow**，保护范围仍仅临时 bridge 的 `tool_call/user_bash`，不是 OS 沙箱或任意扩展进程拦截。识别器迁到 `backends/pi/approvals.ts`，旧 `extensionUi.ts` 保留兼容导出；只做严格格式识别，不能认证发起扩展，不要求“已安装某扩展”才显示 YOLO，也不新增审批或改 Agent 权限。
- 自动策略只接受匹配 one-shot scope、单字段工具审批和唯一 `allow-once` 动作 ID；不按按钮标签、顺序或默认值猜答案，不选择项目/全局/永久/bypass，不替反馈、登录、计划或额外表单字段作答。事实回调后重新选择动作/校验能力；Pi 在最终 prepare 阶段再比对原生单次回复，临时拒绝保留 pending/计时器，不吞询问。
- 执行 capability 检查覆盖旧 prompt/follow-up、标准 handoff、队列接收/实际交付、priority、压缩、AI 命名和私有原生 Allow。真实 await 和 UI 回调后再验；不合并 4.4 的逐操作准入，不给受保护 Pi 的旧 prompt/model/context 等强加另一套 UI/Stop 规则。已识别工具审批的人工非 Block/取消答复同样不能绕过未知执行保护；普通人工反馈及 Block/取消保留原独立人工门控。
- 已验证保护不足的声明只能经可信 main host 的 `acknowledgeUnprotectedExecution` 获得内存确认，按 backend/session/generation/安全声明指纹绑定、上限 1024 条、按最近一次显式确认顺序淘汰（普通任务使用不刷新），未知状态/指纹改变/换代/恢复/关闭/退出/closeAll 均不能复用旧确认；不保存用户答复正文、不持久化、不改变原生权限。确认后仍不能开 YOLO，实际交付仍要求活 UI、ready、健康及非正在 Stop；Stop 完成后的 held 仅保护旧轮工具/自动答复，不阻止新任务送达或重新确认，也不会由任务准入/确认提前清除。Stop 沿用 clear_queue 后 abort 的尽力取消，只返回原真实回执，不声称任务已停止。

**当前没有新增无保护真实后端，也没有新增 GUI/IPC/远程确认入口**。Pi 若失去已验证保护且未获可信 host 确认，保持拒绝；确认路径的演练仅为独立合成宿主证据。将来接入无等价保护的真实后端前，必须提供会话级限制提示/人工确认，并完成 UI 丢失及 Stop 的尽力取消编排，不能把本次纯 capability 判定当作这些生命周期工作流已完成。4.7 单次仲裁/超时/取消与异步 shutdown、4.8 尾帧/退役和生命周期交接、4.9 压缩完整流程仍待后续。

### 初始检查点验证与证据（bb1ed97）

- 新增 **9 组**非 Pi scope/不透明身份的通用能力矩阵：partial、逐 gate unknown/畸形、one-shot 独立降级、缺 hook/无 gate、确认隔离/换代/指纹/清理、无 UI/Stop 拒绝交付、动作与能力重入变化。仍通过 import/create 无 I/O/无 Pi 依赖探针，未放宽 crypto 陷阱。
- Pi backend 从 31 增为 **36 组**：逐 gate 初始拒绝零执行 RPC/零多余探测；已开 YOLO 后降级仍不答；priority/compact/naming/outbox 的真实 await 和最终 UI 回调复验；询问保留及人工反馈/Block；可信 host 确认演练不等于 GUI 已支持无保护后端。当时 **31 组交互、16 组通用 outbox、24 组 workspace/outbox、11 组 corpus** 通过；24 项及 corpus 中直接队列测试仍经旧兼容包装，不能充作生产 commit 语义覆盖，现已迁移，见下方评审修正。
- 完整隔离基线 **28/28 命令**，正式 core **13 组 + 4 组**实际环境继承、**5 组**正式后端产物真实 Pi + loopback、私有 Xvfb **13/13** 旧 GUI/v2 smoke 通过。首轮基线 27/28 的唯一失败为 settings 替身缺少新同名 setter，已仅修测试装配并完整重跑；失败报告保留，未增加生产回退。
- 环境/native 报告的产物哈希核对当时构建；生产图排除 fixtures、测试加载器和旧 Pi 队列单测包装；main 中仅保留原有 SPI_TEST_LIFECYCLE/REMOTE/UPDATE_HELPER 控制名称，不将宽泛字符串扫描当作 fixture 隔离证明。保留已有 React SSR useLayoutEffect 警告，不将本次结果冒充安装包/跨平台实机/真实外部模型/Dev Tunnels 验收，也不据历史路径猜运行 Pi 版本。

报告：
- `.pi/verification/multi-agent-baseline/2026-12-01T19-03-57-393Z/`
- `.pi/verification/pi-environment/2026-12-01T19-04-39-816Z/`
- `.pi/verification/pi-backend-native/2026-12-01T19-05-01-351Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T19-05-01-914Z/`

4.6 初始检查点已按用户要求创建独立本地 commit `bb1ed97` 供评审，不合 main、不推送或发布。下一项仍为 **4.7 通用交互单次仲裁/超时/取消及异步关闭协议**。

### 4.6 评审修正：Stop 后新任务准入、确认缓存与测试覆盖

**修复 held 死锁**：原能力策略在已确认的无保护会话交付和重新确认时也要求 `!held`，而 held 只有下一次 agent_start 才释放，造成新 prompt 无法送达。新增回归先在通用策略和生产 Pi owner/适配器路径复现失败，再将这两处改为拒绝**正在 stopping**，不借用旧轮 held。工具执行和自动代答仍检查 held，确认/任务准入不主动清 hold；也不改变既有队列暂停、B.4/B.5 或 Stop 中 agent_start 的保守规则。

新用例验证标准 submit、旧 prompt、priority、outbox、压缩、命名六条路径：Stop 未结束时执行/确认拒绝；Stop 结束且 held 仍为 true 时，新任务可以进入后端。测试不再手动先发 agent_start 解围；仅 prompt 真正到达合成 native writer 后，才按因果顺序模拟新轮事件。压缩/命名不产生新轮事件也能通过自己的准入，旧轮工具继续被 held 拒绝。此项是合成宿主/实际适配器证据，不是新增无保护真实后端的实机验收。

**确认缓存**：重新显式确认已有键时先删除再插入，使上限 1024 条按最近一次确认顺序淘汰；普通执行使用不刷新，不能称为任务访问 LRU。新增满容量/重新确认/普通使用/淘汰边界测试，确认仍是内存、generation 和安全指纹限定，不改变原生权限。

**补齐 4.5 测试意见，而非只更名**：
- workspace 的原 14 个队列用例和 corpus 的 4 个队列用例均改为直接加载生产 `agents/messageQueue.ts` 与 Pi outbox 转换器，模拟 writer 自己在首次写入前 commit，不再由兼容包装代做。
- workspace 现为 **26 项：16 项生产内核/转换器队列用例 + 10 项 UI/状态用例**，新增 pre-commit 拒绝/异常、准备期间 freeze 的零写入/pending 断言；post-commit 抛错才保留 failed/中文不确定提示。它们仍是内核/转换器单测，不能冒充整条生产 Pi I/O 路径；后者另由 Pi backend/native/GUI 门禁验证。
- corpus 现为 **12 项**，新增静态装配约束，阻止上述宿主重新加载旧包装或注入过期相对 mock。extension-ui、workspace-actions、sessions、session-health 中无效的 `./messageQueue` mock 已删除。旧包装当前没有生产/测试宿主加载，仅留待 9.5 统一清理。
- §14 及本节初始证据已更正，明确旧 24 项和 corpus 的历史包装层次，未重写历史报告或把其追认为生产 commit 证据。

**尚未扩大的小问题**：当前 Pi 安全能力静态，动态降级时旧 YOLO enabled 仍可能显示选中而实际停止代答。此轮没有新增能力变更通知/GUI 状态；接入动态安全能力前，必须在快照/GUI 明示有效可用性或自动关闭，已登记 6.1。无保护真实后端接入时，还须同批提供确认入口、能区分“需要确认”与“临时不可用”的结构化结果和本地化提示（6.4/GUI）；当前英文 unavailable/unsupported 与 main 内存 API 不等于已完成该体验。

评审修正全量复跑：**28/28** 隔离基线、**11** 能力/确认、**37** Pi backend、**26** workspace、**12** corpus、原 **31** 交互/**16** 通用 outbox、正式 core **13 + 4** 实际环境继承、**5** 正式产物真实 Pi + loopback、私有 Xvfb **13/13** GUI/v2 全部通过。环境/native 报告哈希核对当前构建；保留既有 SSR 警告，不声明安装包、跨平台实机、真实外部模型或 Dev Tunnels 已验收。

- `.pi/verification/multi-agent-baseline/2026-12-01T20-56-58-247Z/`
- `.pi/verification/pi-environment/2026-12-01T20-57-40-438Z/`
- `.pi/verification/pi-backend-native/2026-12-01T20-57-53-865Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T20-57-54-420Z/`

本次评审修正按用户要求 amend 到 4.6 commit `6189397`，仅在重构分支，不合 main、不推送或发布。4.7 当前落实见 §16；4.8–4.9 仍未完成。

## 16. 第 4 阶段进行中：已完成 4.7 通用交互仲裁与异步关闭

### 一份仲裁状态与 Pi 私有转换

- `agents/interactionManager.ts` 持有唯一 pending/recent、时限和单次消费状态，由 AgentManager 按 backend 创建/持有；正式 Pi owner 与 manager 指向同一实例。不同 backend、manager 和不透明会话 ID 隔离。资源创建或 backend 注册失败仅按引用回滚本次未注册实例，不删除原有资源/订阅，也不建立第二 writer。
- 仲裁器的请求/答案类型参数是**可信 main 宿主的私有 payload**，不是 IPC/原生命令通道。宿主必须提供校验器：标准宿主使用共享 AgentInteraction/Answer 校验；Pi 的 `ExtensionUi` 只保留原生格式/答复校验、快照/中文兼容错误及最小审计转换，不再保存第二份 pending/recent/timer。标准投影继续按原方式校验，不反造 Pi DTO，不切换旧 GUI/preload/v2。
- 人工、自动、超时、取消经同一 ID 的“准备→消费→一次写入”路径。准备期预留拒绝第二响应者；取消/到期可抢占准备，forget/关闭使旧准备失效，不能产生幽灵卡片。门控返回 null 是确定未写，保留原询问、ID 和 timer，自动退人工；实际/不确定写失败只消费一次、审计 failed、不重放，异常正文不进入审计。
- 保留每会话 pending ≤128、recent ≤2048、原生 timeout 上限 2^31−1 ms；无原生 deadline 不创建人工超时。Pi 自动资格仍最多 10 分钟，前后回调均复验，资格过期只退人工、不擅自取消普通反馈。询问克隆与私有 owner/generation lease 分离，审计仅 ID/结果及 Pi 兼容适配器/工具元数据，无用户答案或命令正文。
- Stop 仍同步冻结答复，先清原生队列再取消交互/abort；Stop 完成后的新普通反馈不借用 held/enabled，仍可人工回答。旧轮工具/自动答复继续 held，不解除 4.6 评审确认的保护取舍、不恢复暂停队列或重放已拒工具。

**写入契约边界**：本次仲裁内核保留 Pi 的同步首次写入 closure，不声称实现任意后端异步答复 ACK。若误接返回 thenable 的 writer，保守消费为不确定失败并观察拒绝，不虚报成功、不自动重放；真实异步答复后端接入前须定义并测试对应 receipt 契约。生命周期尾帧排空、恢复后的标准会话显式退役/换绑仍属 4.8。

### 同步封闭准入，再等待所有关闭结果

`AgentManagedOperations.shutdown` 现在为 `void | Promise<void>`；每个后端须同步冻结自己的执行/答复，再返回可选异步清理。`AgentManager.closeAll()` 先封闭执行/答复/自动化/任务能力准入、清确认记录，单飞 Promise 在任何回调前登记；所有 backend 和自有交互/outbox 都尝试关闭，用 allSettled 同时处理同步异常与异步拒绝，等待最慢清理完成后再成功或抛 AggregateError。关闭中不允许迟到注册/资源创建，重入取得同一 Promise。

LegacyPiFacade 返回原 shutdown 结果（含 Promise 身份/拒绝），不丢弃；core.dispose 及测试/finally 调用者等待它。正式 core 也提前登记重入安全的 dispose/服务关闭 Promise，**先同步冻结服务，再触发窗口 close 回调**，并在一个后端异步失败时仍等待慢服务、清理所有自有资源。普通确认退出/更新重启也先同步冻结，保留 setImmediate 退栈顺序；退栈后等待清理 settle 或至多 5000ms，先到者只派发一次 app.quit。超时仅记录仍 pending 的固定服务名，不把清理改为成功；core.dispose 仍完整等待。Pi 自身 closeAll 仍是同步发出关闭请求，不把等待管理关闭回执冒充 stdout 已排空、进程/工具已停止。

### 初始 4.7 检查点验证与证据（85eee43）

- **13 组**独立非 Pi 仲裁用例：标准组合字段/多选/确认、结构复验、克隆/lease 隐私、无默认超时、显式超时、原 timer 保留、Stop 后反馈、手动/自动单 ID、自动资格回调过期、准备期重入/取消/到期/forget/关闭抢占、旧 owner 拒绝、写入失败/误接 async writer 不重放、有界 pending/recent 和观察者异常。构造/导入无时钟、timer、Pi、Electron、文件或网络调用；原 crypto 陷阱未放宽。
- manager/facade **9 组**，新增混合同步/异步失败、另一后端尚未关闭时继续等待、同步拒绝、重入/单飞及 façade Promise 身份/拒绝；**38 组** Pi backend 验证共享实际仲裁器、注册/factory 回滚/冲突不误删；原 **31 组** Pi 交互、**16** outbox、**26** workspace、**12** corpus 均通过。
- 正式 core **15 组**，增加异步失败 + 慢 remote client + 重入 dispose + 窗口回调前已拒答，以及普通确认退出等待异步关闭的正式产物检查；另 **4 组**实际子进程环境继承通过。初次慢服务用例曾未初始化惰性 client，已修宿主装配；一次窗口定位错误导致 finally 等待未释放 gate，Node 在无活动句柄时提前退出。现测试用确切窗口、finally 必释放 gate、完成标记在全部清理后输出，未完成会在 beforeExit 失败。`22-16-19-720Z` 的基线虽汇总 28/28，但缺 core 完成标记，**不作为完整通过证据**，保留原报告不改写。
- 最终完整隔离基线 **28/28**，核对所有完成标记；正式后端产物真实 Pi + loopback **5 组**、私有 Xvfb 旧 GUI/v2 **13/13** 通过，正式集成也断言唯一 manager-owned arbiter 引用。初始环境/native 报告哈希核对当时产物，生产图排除 fixtures/测试 loader/旧队列包装；仅保留原有测试控制名称与 SSR 警告，不推断历史进程版本。

报告：
- `.pi/verification/multi-agent-baseline/2026-12-01T22-27-47-583Z/`
- `.pi/verification/pi-environment/2026-12-01T22-28-27-850Z/`
- `.pi/verification/pi-backend-native/2026-12-01T22-29-01-129Z/`
- `.pi/verification/pi-backend-smoke/2026-12-01T22-29-01-658Z/`

初始检查点已按用户要求在 `refactor/multi-agent-backends` 创建本地 commit `85eee43` 供评审，保留 4.6 历史，不合 main/推送/发布；未验收正式安装包、跨平台实机、真实外部模型或 Dev Tunnels。下一项仍为 **4.8 尾帧排空、Stop/健康/恢复生命周期交接及标准会话退役/换绑**，4.9 压缩完整编排仍待后续。

### 4.7 评审修正：确认退出的 5 秒宽限期限

评审指出：allSettled 会完整等待，但 SDK/网络连接或未来 backend 的关闭 Promise 可能永不 settle，因此不能让用户已确认的 Quit/restart 无限等待。新增用例先在原正式产物复现没有 deadline 的失败，再仅修改 core 的退出派发路径：

- 同步冻结和 setImmediate 退栈顺序不变。退栈后设置 **5000ms** 退出期限；清理先成功/失败则取消 timer 并退出，到期仍未结束也继续 app.quit。固定的单次 dispatch 防止 timer、清理完成或迟到拒绝重复退出；更新重启使用同一回调，已有 relaunch 登记不改变。
- pending 跟踪仅使用 `terminals`、`agent-manager`、`remote-host`、`remote-client` 固定服务名，settle 后移除。到期只输出期限及尚未完成的服务，不输出底层异常、URL、认证信息、命令或会话内容。这是服务级诊断，不声称能定位 SDK 内部每个 peer 的关闭阶段。
- **期限只约束已确认的退出意图，不改变清理 Promise**。`core.dispose()` 不以超时冒充成功，仍等待全部结果并保留失败；主动 dispose 会撤销退出 timer，旧 timer/迟到清理也不能再调用 app.quit。该期限不是工具/进程停止确认，也不能中断阻塞 JS 事件循环的同步调用；Pi closeAll 仍只是发关闭请求，尾流/进程交接仍属 4.8。

正式 core 用例由 15 增至 **17 组**：受控 timer 核对实际产物调度值 5000ms；普通退出及更新重启在多个清理 Promise 至期限仍未 settle 时继续退出并只记录 pending 服务；清理先完成取消期限；迟到拒绝被观察且不重复退出；超时后的 dispose 仍等待，主动 dispose 撤销期限。gate 均在 finally 释放、完成标记仍在全部清理后检查。这些是合成服务/受控时钟的正式产物测试，不是实际等待 Dev Tunnels 断网五秒的网络实机测试。交互审计元数据与交互 timer 的 unref 行为本轮未改。

最终 **28/28** 隔离基线、**17 core + 4** 实际环境继承、**5** 正式产物真实 Pi + loopback、私有 Xvfb **13/13** GUI/v2 通过；38 backend、13 通用仲裁等原检查保持通过，保留已有 SSR 警告。首轮 native 在第五项 `getSnapshot` 的活动任务保护处返回既有只读 conflict（其余四项通过），失败报告 `.pi/verification/pi-backend-native/2026-12-02T03-16-52-515Z/` 保留；未改快照契约或重试生产副作用，在新临时根完整复跑一次后通过。

- `.pi/verification/multi-agent-baseline/2026-12-02T03-15-28-915Z/`
- `.pi/verification/pi-environment/2026-12-02T03-16-10-397Z/`
- `.pi/verification/pi-backend-native/2026-12-02T03-17-54-872Z/`
- `.pi/verification/pi-backend-smoke/2026-12-02T03-17-55-443Z/`

环境/native 产物哈希核对当前构建；未验收安装包、跨平台实机、真实外部模型或 Dev Tunnels。本次评审修正按用户要求 amend 到当前 4.7 commit，不合 main、推送或发布；4.8/4.9 未提前实施。

## 17. 第 4 阶段进行中：已完成 4.8 生命周期协调、退出尾流与恢复交接

### 通用协调与 Pi 私有事实

- `agents/agentLifecycle.ts` 由 AgentManager 按 backend 唯一创建/持有；健康探测/恢复单飞、Stop 顺序、恢复交接和关闭后的新工作拒绝归入传输无关内核。ID 与返回值不解释为路径/Pi DTO；原生健康状态解释、文件存在性、ready/token、RPC 和历史转换仍由 Pi 适配器提供。导入/构造不调用文件、网络、进程或计时器。
- 所有单飞在调用注入代码前登记，重入得到同一 Promise。资源冲突/注册失败按引用回滚本次生命周期实例，不误删已有 backend/manager 的资源。恢复会解除旧健康探测占位，旧结果完成不能清除新探测锁；其原生响应仍须经过 runtime/generation 校验。
- Stop 同步设置 stopping/held，暂停 GUI outbox，然后依次 clear_queue → 取消交互 → abort。每个 await 及交互取消回调后复查原 owner，换代/shutdown 后不向替代进程发 abort、不取消新询问；旧 release 不释放新 generation。clear_queue 成功的真实文本回执独立保留，包括重复项；abort 失败/owner 已变是 unconfirmed，不自动重试，不虚构图片或任务已停止。
- 恢复先锁定并冻结健康/执行、outbox、交互，再通知 recovering；等待原 writer 退出和 stdout 排空后，显式退役旧标准句柄，再按原保存引用启动替代进程。缺文件不新建；失败保留可再次恢复的原生身份，旧 drain/ACK/人工答复不得复活。YOLO 在新 generation 默认关闭，失败项/附件仍保留，队列不自动恢复/重放。

### exit 不等于 stdout 已读完

- `PiRuntime.onExit` 立即设置 hasExited、拒绝全部待答/新 RPC；不清 UTF-8 decoder 或半帧。stdout end/close（child close 兜底）时结束读取、丢弃无 LF 的不完整尾帧。退出后独立启动 2 秒输出宽限期；仍无 EOF 则 destroy 旧 stdout，经 close 完成截断收尾，记录一次固定诊断。自然关闭撤销计时器；exit + 输出通道关闭后仅触发一次 onDrained，不把截断冒充无损排空。
- PiManager 的尾流读权限只依赖原 runtime 身份/未退役/未排空，不再借用 currentLease 写权限。只转发消息、工具输出、公开 notify 等只读事件；agent_start/settled、队列、压缩/重试控制、私有 ready/title-result、审批及用户询问均不能从尾帧恢复 ready/healthy、唤醒队列或写答复。标准消息错误仍仅白名单 code。
- `waitForExit()` 有界等待退出 + stdout 关闭（自然排空或宽限期截断），不主动发信号；`close()` 保留 stdin EOF 和 3 秒后的原有信号宽限。显式恢复的 `terminate()` 单次发 SIGKILL，等待同一个退出/通道关闭 Promise；进程真实退出与旧输出通道关闭缺一不可，未完成时 5 秒等待仍拒绝。2 秒宽限只在 exit 后启动，不能靠销毁管道伪造进程退出，也不声称扩展的子孙进程已停止。
- PiManager.closeAll 现为重入单飞 Promise：同步冻结所有会话并关闭，再 allSettled 等待每个 native writer/尾流，包括已退出的保留标签。关闭通知晚于尾输出，仅清理匹配 owner 一次，失败聚合拒绝。core 的既有 5000ms 已确认退出期限仍独立，不更改 core.dispose 的等待语义，也不保证退出期限到达时所有清理都已成功。

### 标准会话恢复边界

旧 PiBackendSession 在恢复交接时收到单次 ready=false / transport=exited 终态（并取消剩余投影询问），先失效再调用消费者；它不会跟随同 sessionId 的新进程静默换代。消费者可用旧句柄的持久 `identity.reference` 再 createSession，绑定恢复后的当前 runtime，读取健康状态/历史；不会再创建第二个 Pi。旧句柄的读取/提交/答复仍 unavailable，新 generation 的完整标准投影/快照与 GUI 接入仍按第 6–7 阶段推进。

### 初始 4.8 验证与证据（d595e4f；评审修正见下）

- **10 组**非 Pi 生命周期测试：manager/backend/实例隔离、引用回滚、同步重入、Stop 顺序/回执/失效、恢复等待与失败重试、关闭阻止新 writer、旧健康单飞占位退役。原 **9** manager/façade、**13** 通用仲裁、**16** outbox、**11** capability 矩阵保持通过。
- Pi runtime **11 组**，新增每个 UTF-8 字节切分点横跨 exit、exit 后立即拒绝 RPC/迟到 ACK、EOF 前继续输出、无 LF 尾帧丢弃及单次 drained 通知。Pi backend **44 组**，覆盖尾帧仅输出、恢复显式退役/新绑定、旧 Stop 回执不影响替代询问、关闭先尾帧后通知、shutdown 等待及已退出标签释放；原 **34** 健康/恢复、**31** 交互、**26** workspace、**12** corpus 保持通过。
- 完整隔离基线 **28/28**；正式 core **17 + 4** 实际环境继承，完成标记已核对；正式后端产物 + 本机真实 Pi + loopback **7 组**，新增真实恢复/历史重新绑定不调用模型、不重放任务，以及原生关闭确实退出/排空。旧 GUI/v2 私有 Xvfb smoke **13/13**。环境/native 报告 SHA-256 与当时 out/main 产物一致，生产图仍排除 fixture/测试宿主。
- Xvfb 由发行版包仅在临时目录解包，通过 SPI_XVFB_BINARY 显式指定；不修改系统安装、不借用共享桌面。已有 React SSR useLayoutEffect 警告保留，未修改 4.7 的退出常量或受控计时器测试。

报告：
- `.pi/verification/multi-agent-baseline/2026-12-02T16-38-04-525Z/`
- `.pi/verification/pi-environment/2026-12-02T16-40-01-107Z/`
- `.pi/verification/pi-backend-native/2026-12-02T16-39-08-785Z/`
- `.pi/verification/pi-backend-smoke/2026-12-02T16-40-01-102Z/`

本轮仅在 refactor/multi-agent-backends 创建新的本地 commit，不 amend 4.7、不合 main、不推送/发布。未新增无执行保护真实后端，其 UI 丢失/Stop 尽力取消及会话知情确认必须在实际后端/GUI 接入前另外完成并验证，不能用当前纯能力或协调器测试冒充真实宿主体验。未改变用户配置/模型/provider/密钥/权限、旧 GUI/preload/Pi DTO/v2/活动数据或安装身份；正式安装包、跨平台实机、真实外部模型/Dev Tunnels 仍未验收。下一项为 **4.9 完整压缩编排**。

### 4.8 评审修正：继承 stdout 的子进程不能无限阻塞关闭/恢复

评审确认初始版本的漏洞：退出与 EOF 分离后，第三方扩展启动的子孙进程可能继续持有 stdout。普通关闭只等 onDrained，可能永不发 closed；已退出会话的 close/recover 即使 5 秒等待失败也没有关闭该通道，已开始关闭的标签还会保留 closing 标记且 outbox 已删除。先用新增 runtime 用例在旧实现稳定复现“exit 未创建独立宽限计时器”的失败，日志保留 `.pi/verification/pi-exit-drain-review/before.log`。

- runtime 在 exit 时自行登记 **2000ms** 宽限计时器，不依赖 close/terminate/waitForExit 是否被调用。宽限内继续解码完整尾帧；自然 EOF 撤销计时器，迟到的已撤销回调不销毁或告警。到期仍未关闭则 destroy **本 runtime 的旧 stdout 读取通道**，实际 close 仍走幂等 endOutput/onDrained，之后才释放/替换 owner。
- 仅输出一次固定诊断 `Pi stdout did not close after exit; tail output may be truncated.`，经既有 stderr 日志路径，不新增 raw UI/IPC 事件，不包含缓冲内容；诊断消费者抛错不能阻止关闭。丢弃不完整尾帧，不重放旧 ACK、不恢复 ready/队列/交互。不发信号给子孙进程，不将截断宣称为输出完整或任务已停止。
- 未观察到进程退出时不会启动该宽限期，原 5 秒终止等待仍可失败，不允许管道关闭替代真实退出证明。Stop 的既有 unavailable 报错差异、标准会话显式退役后重新 createSession 的取舍、先 exited 健康再展示尾消息的顺序均保持不变。

验证：runtime 现 **14 组**，新增 exit 无等待调用者也会截断/单次通知、宽限内 Unicode 保留/无 LF 尾帧丢弃、自然 EOF/迟到 timer、诊断异常及未退出进程不得交接。正式产物 + 真实 Pi + loopback 现 **10 组**：隔离扩展实际启动继承 stdout 的自有子进程，覆盖运行中普通关闭、已退出后关闭、恢复、新标准绑定和 shutdown；各路径只截断/诊断一次、标签可释放/恢复、无模型任务重放。自有 holder 仅靠临时标记存活，清理删除标记后退出，并有存活上限，不按 PID/名称清理用户进程。完整 **28/28** 基线、正式 core **17 + 4** 实际环境继承、私有 GUI/v2 **13/13** 全通过，完成标记及当前产物哈希已核对；既有 SSR 警告保留。

评审修正报告：
- `.pi/verification/multi-agent-baseline/2026-12-02T19-41-04-102Z/`
- `.pi/verification/pi-environment/2026-12-02T19-42-00-601Z/`
- `.pi/verification/pi-backend-native/2026-12-02T19-39-56-808Z/`
- `.pi/verification/pi-backend-smoke/2026-12-02T19-42-00-593Z/`

本次按用户要求将评审修正 amend 到 4.8 commit，保留 4.7 和更早历史；不合 main、不推送/发布。4.9 未实施；正式安装包/跨平台实机/真实外部模型/Dev Tunnels 的未验收边界不变。

## 18. 已验收 4.9：通用手动压缩编排（第 4 阶段收尾）

### 所有权、单飞与独立准入

- 新增 `agents/agentCompaction.ts`，由 AgentManager 按 backend 唯一创建/持有，PiManager 与正式后端指向同一实例；注册/factory 失败按引用回滚，不误删其他实例。手动 reservation、指令比较、block/读取/调用/刷新/释放的编排已不再由 PiManager 的 Map/compactOptions 保存。协调器不解释 Pi DTO/路径/provider，不创建文件、进程、网络或计时器。
- 指令校验移至共享 `shared/agent/compaction.ts`，旧 contextUsage 导入路径仅重导出；保留 16000 字符、拒绝 NUL、trim 后空值等于默认及内部换行/斜杠为字面文本的语义。先校验，再查在途；同指令返回同一个 Promise，异指令立即冲突，不重复套用起始空队列条件。锁在所有注入回调前登记，安全/UI/状态读取的同步重入也不能启动第二次压缩。
- 新申请仍逐项应用 B.5：存在/current/未退出、非 closing/delete/recover/shutdown、ready、活 UI、严格 healthy、无运行/Stop/命名、无待答询问/GUI 队列（含暂停和编辑项）。已观测的原生压缩仍会拒绝新手动 RPC，但归入 busy 类事实，不提示用户检查/恢复健康会话；本次手动 reservation 本身不算另一把压缩锁；漏失结束仍由既有显式健康探测的 isCompacting=false 校准，不擅自清观测标志或恢复暂停队列。
- Pi 先读取注入的活 UI，再基于该观察检查实时执行能力，随后获取纯操作事实，不在能力检查后再次调用 UI。初始原生状态读取后重复检查当前安全和非队列准入；只豁免 reservation 后新增的 pending messages，不豁免新询问、Stop、命名、运行或健康/能力变化。

### 原生调用、刷新与队列边界

- 先 block 再读取原生状态；原生仍在 streaming/compacting 或未选模型时拒绝。Pi 适配器只调用原生 `compact`，保留 customInstructions、10 分钟超时及既有脱敏错误分类，不替换成 prompt、不修改模型/权限。
- 压缩期间新普通/优先消息仍进入同一 outbox，不能提前 steer/drain。除原队列 block 外，实际 queued handoff 也检查手动 reservation，避免等待中的交付绕过锁。新编辑项仍可保留，释放只 wake、不 Resume；原 paused 状态、附件和失败项不自动恢复/重放。
- 仅原 owner/generation 且不处于退出/关闭/删除/恢复/shutdown 时读取最终 state/history 并发出旧 `spi_session_compacted`；刷新不触碰 renderer 的草稿、附件、待发送项。getState 也在写入会话文件身份/健康之前及通知回调后检查 generation，旧响应不能污染新代。
- 新 owner 启动/旧 owner 释放会退役旧 reservation。迟到的 compact/history/refresh 结果不能发布旧替换历史，不能删除新锁或 wake 新队列；finally 仅释放本次锁。失败不自动重试，保留显式重试。错误/清理回调失败也先释放本次锁，已有执行失败不被 wake 异常覆盖。

### 初始检查点验证及证据边界（f84df02）

- **14 组**新增非 Pi 编排测试：资源隔离/回滚、指令校验与 Promise 身份、逐条件零读取拒绝、回调重入、先 block、锁后新消息正例、异步/最终事实复验、缺模型/原生忙、各 await 后换代、关闭/旧完成不触及新锁、显式重试、异常释放及真实通用 outbox 的优先/FIFO/编辑/暂停行为。新增无副作用导入/构造探针，复用 manager 测试命令，不新增生产加载入口。
- Pi backend **50 组**：新增 factory 冲突、正式安全/UI/原生读取重入、最终回调的能力/健康/Stop/命名/询问等逐项拒绝、初始状态等待期的新普通/优先/暂停编辑项、实际恢复后旧刷新不影响新压缩、旧 generation 状态不修改新文件/健康。旧假 Map 注入用例改为生产在途 reservation；Pi backend 和新编排测试均在完整清理后核对完成标记。实现期测试宿主的 void deferred 类型和一次性 gate 引用已修正，未为通过测试放宽生产门控。
- 完整隔离基线 **28/28**；既有 **14** runtime、**34** 健康/恢复、**31** 交互、**16** outbox、**8** 上下文/压缩、**26** workspace、**12** corpus、正式 core **17 + 4** 实际环境继承继续通过。原有 React SSR useLayoutEffect 警告保留。
- 正式后端产物 + 本机真实 Pi + loopback **11 组**，新增正式 manager-owned compact 合并/冲突、字面指令、历史刷新和编辑中队列/图片不丢且没有额外 prompt。压缩使用隔离 session_before_compact 钩子返回确定性摘要，验证真实 RPC/历史/事件路径，不声称验证真实外部模型的摘要质量。原继承 stdout 的关闭/恢复/shutdown 场景保持通过。
- 源码正式入口 + 私有 Xvfb 旧 GUI/v2 smoke **13/13**，包含上下文指示器、空会话失败、左右键压缩指令、草稿保留及主题/窄屏；环境/native 报告的 SHA-256 与当时 out/main 产物一致。renderer/preload/远程 v2/API/旧活动数据格式未切换，生产源图排除 fixtures/测试宿主。

报告：
- `.pi/verification/multi-agent-baseline/2026-12-02T20-17-01-483Z/`
- `.pi/verification/pi-environment/2026-12-02T20-18-45-451Z/`
- `.pi/verification/pi-backend-native/2026-12-02T20-18-45-474Z/`
- `.pi/verification/pi-backend-smoke/2026-12-02T20-18-45-444Z/`

本检查点按用户要求创建新的本地 commit，不 amend 4.8，不合 main、不推送/发布。第 4 阶段的当前 Pi 路径/通用核心迁移已实现；下一项是 **第 5 阶段：历史目录与新旧数据隔离**，M2 仍需第 5–6 阶段完整验收。未新增无执行保护真实后端，相关知情确认/UI 丢失尽力取消仍须在实际宿主/GUI 接入前验证；正式安装包、Windows/macOS 实机、真实外部模型/Dev Tunnels 未验收。旧兼容 façade/队列测试包装及重复 parser 的最终清理仍按第 9 阶段执行，不提前删除回退边界。

### 4.9 评审：检查点接受；原生压缩提示应分类为 busy

用户已接受 f84df02 作为 4.9 检查点，第 4 阶段通用迁移完成。评审发现的小问题成立：将 observedCompactions 映射到 compacting 会先命中 unavailable，使健康的自动压缩会话收到不必要的检查/恢复提示。新增断言已在旧实现复现该文案，日志 `.pi/verification/compaction-busy-review/before.log`。

工作树小修仅调整 Pi 事实转换：排除本次手动 reservation，原生压缩观测计入 running/busy；通用准入及不可用条件的优先级不改。新增 3 组生产回归（Pi backend 共 **53 组**），覆盖原生自动/手动/未知压缩、running 真/假、状态 await 中新观测，以及非健康/无 UI/未 ready/关闭/删除/恢复/shutdown 仍优先 unavailable；同时检查实际原因、等待提示和零额外执行 RPC。outbox 的 admission/queue-state 观察项按评审意见不改。

本次完整隔离基线 **28/28** 通过，报告 `.pi/verification/multi-agent-baseline/2026-12-02T21-15-44-706Z/`，含 typecheck、14 组通用编排、53 组 Pi backend、原上下文/健康/UI/设置等确定性测试及构建/隐私检查。保留已有 SSR 警告。本次未重跑真实 Pi 或 GUI smoke，前述初始产物报告不作为这次工作树小修的重新验收证据。该轮仅修改工作树；随后按用户要求与 5.1 一并纳入新的本地提交，不 amend 4.9，不推送/发布。

## 19. 第 5 阶段进行中：已实现 5.1 旧配置拆分与原子写入

### 旧格式与 Pi 启动职责分离

- `config/legacyGuiConfig.ts` 现在只持有显式 userData 下的旧 `spi-config.json` 数据读写，不导入 Pi discovery/invocation 或 Electron，不捕获 HOME、Agent 目录。新 `agents/backends/pi/launcher.ts` 接收最小配置端口，组合原有 discoverPi 与 Node 可执行文件/版本验证；createApplicationServices 和旧 piFinder 兼容包装共用此组合。公开旧 IPC/方法名不变，原生 Node/shim/环境规则不改。
- import/create 不读写配置、不探测或启动进程；旧配置缺失时显式读取也不 mkdir/写入默认文件。Node 路径的存储层仅保存已选值，**公开 node:set-path 仍经 Pi launcher 验证 >=22.19 的绝对可执行路径**，清空仍删除旧 nodePath 字段。验证在事务外先进行，随后重新读取最新配置，避免验证期间的新 pins/layout 等编辑被覆盖。

### 单一同步原子事务与失败保护

- 新 `config/atomicJson.ts` 对同一主进程内的 Pi/Node 路径、pins、layout 写入统一读改写。没有配置文档缓存；不同实例均读取最新已提交内容，目录真实路径别名共用同文件重入 guard。普通 IPC 在事件循环上同步串行完成；同步重入显式拒绝，错误使用异步 updater 也在提交前拒绝并观察其拒绝，不把半份前缀数据写入文件。
- 只在写入时创建父目录；同目录 UUID 临时文件以 wx/0600 独占创建，完整 write → fsync → close 后 rename 替换旧文件。open 碰撞不会删除非本次创建的临时文件；写入/fsync/rename 失败保留原字节并清理自有临时文件，释放 guard 后可显式重试。此处不是跨进程文件锁，也不声称解决旧版二进制并发写入或所有文件系统的断电持久性；仍不支持两个版本同时共享活动 userData。
- 对可解析的合法对象，未知根键/其他配置字段完整保留；layout 保存仍是已知字段的快照替换（遗漏即删除该已知字段），同时保留旧文件中的未来布局键。旧 loadLayout 的 cwd 存在性过滤仍只影响读出的旧视图，不回写文件。后续只读迁移须在 5.4 独立处理原始来源，不能把这个兼容视图当作已实现的导入器。
- 合法 UTF-8 BOM 正常读取，读取不改字节；成功写入规范化为无 BOM UTF-8，未知字段仍保留。只读遇到坏 JSON/非法 UTF-8/非对象根仍不修改数据；**仅旧配置写入口**可在完整保存原始字节备份后重建，通用 JSON updater 默认严格拒写，未来新 schema 状态文件不得启用旧配置的恢复选项。不可读、备份失败或提交失败不覆盖原文件，错误带原配置路径但不回显正文。详细恢复顺序与边界见下方评审修正。
- 所有新配置及损坏备份统一为 0600（实际权限仍受平台语义约束）；此前依赖其他账户读取 0644 配置的用法会受影响。目录符号链接/别名仍支持，但**单个 spi-config.json 若为符号链接，原子 rename 会将该链接替换为普通文件，不更新链接目标**；本轮选择明确记录并测试这一语义，不自动跟随链接写入外部目标。

### 初始 5.1 验证与证据（a083802；评审修正见下）

- 新增 `npm run test:legacy-config`，**15 组**确定性测试：无副作用依赖图/import/create、缺失读取零创建、四类写入的完整私有原子替换、跨实例最新读改写/profile 隔离、未知根/未来布局键保留、只读过滤、坏 JSON/UTF-8/根类型/访问失败、写入/fsync/rename 故障、临时文件碰撞、同文件及目录别名重入、序列化/验证期间的编辑、异步 updater 拒绝，以及 native launcher 的显式发现/验证/清空路由。未依赖 Windows symlink 管理员权限，Windows/macOS 实机仍未验收。
- 正式构建 core 检查从 17 增至 **18 组**，通过原有 pi:set-path/node:set-path/pins:toggle/layout:save 测试实际生产配置写入、未知键/0600/坏文件保护及不启动 Pi backend；另 **4 组**实际生产环境继承通过。settings 测试宿主同步采用正式 launcher 组合；旧 launch fixture 显式创建自己的前置目录，不向生产恢复“读取即 mkdir”的副作用。
- 完整隔离基线现 **29/29**（新增 legacy-config 门禁），含原 **53** Pi backend（保留前序 busy 提示修正）、**14** 压缩编排、**14** runtime、**34** 健康/恢复、**31** 交互等原检查。正式产物 + 真实 Pi + loopback **11 组**、私有 Xvfb 源码正式入口旧 GUI/v2 smoke **13/13** 全通过；后两者也覆盖当时工作树中前序 busy 小修的集成兼容性，不把早期报告冒充该轮证据。完成标记及环境/native 哈希均核对当时 out/main 产物，原 SSR 警告保留，继承 stdout 测试的固定截断诊断为预期输出。

最终报告：
- `.pi/verification/multi-agent-baseline/2026-12-02T21-56-46-558Z/`
- `.pi/verification/pi-environment/2026-12-02T21-57-55-875Z/`
- `.pi/verification/pi-backend-native/2026-12-02T21-57-55-907Z/`
- `.pi/verification/pi-backend-smoke/2026-12-02T21-57-55-871Z/`

本轮仅实现 **5.1**，没有创建/导入新 spi-agent-state.json，没有切换正式布局、pins、远程 layouts 或 v2，也未实现 catalog/会话根目录修正（5.6）。下一项为 **5.2 新状态文件与 AgentLayoutState**；5.3–5.7 仍按原顺序推进，M2 未完成。所有配置/进程测试使用自有隔离根，未更改真实用户配置；本次按用户要求将 5.1 与前序 busy 提示分类修正一并创建新的本地 commit，不 amend 4.9、不合 main、不推送/发布。正式安装包/跨平台实机/外部模型质量/真实 Dev Tunnels 的未验收边界不变。

### 5.1 评审修正：接受 BOM，损坏旧配置先备份再恢复，Pi 保存错误可见

评审指出 a083802 的恢复缺口成立：读取错误返回默认视图，但所有写入持续拒绝，且旧 Pi 路径保存没有错误展示。先以带 BOM 的合法旧文件复现 loadPinned 丢失已有值，失败日志保留 `.pi/verification/legacy-config-recovery-review/before.log`。本轮修正没有启动 5.2 或改变新状态文件的严格损坏策略。

- UTF-8 解码仍启用 fatal 校验，但使用默认的 BOM 剥离行为；BOM 本身不是损坏，不生成 corrupt 备份。合法内容只在实际保存时转成无 BOM UTF-8，不改变未知字段的值。
- `readJsonObject` 保持严格只读；无副作用的缺失/损坏读取不创建目录、不备份、不重置。通用 `updateJsonObject` 默认拒绝坏 JSON/UTF-8/非对象根；仅 legacyGuiConfig 的四类写入固定传入布尔 `recoverCorrupt: true`，不从配置内容读取这个开关。读权限/I/O 错误不能被当成损坏数据重置。
- 可读取但无法解析的旧文件恢复顺序：准备完整新配置临时文件 → 将原始字节写入私有备份临时文件并 fsync/close → wx 独占保留备份名 → rename 发布完整备份 → 主进程尽力记录备份路径 → rename 提交新配置。备份名形如 `spi-config.json.corrupt-<UTC时间戳>-<UUID>`，不回收或覆盖既有备份。空占位名只由本次操作拥有，发布失败清理该占位及自有临时文件；备份完成之前绝不替换配置。损坏重建不猜测或合并残缺字段，新对象仅应用这次合法更新；旧值保留在原字节备份中，必要时应退出应用后修复并恢复。
- 准备/备份失败时原字节不变，不能为了“自愈”跳过备份；最终配置 rename 失败时原文件与已完成备份都保留，日志只表示备份已保存，不谎报配置提交成功。日志只含固定前缀/路径，不含原文，日志异常不阻止已经具备完整备份的安全提交。仍没有跨进程锁或所有文件系统断电持久性的保证。
- App 的手动 Pi 路径保存处理器捕获保存与后续发现错误，在现有 `role="alert"` 提示区显示错误/路径；保留输入并允许重试，不再产生未处理的 click rejection。布局/pin 的可读损坏情形由后端恢复路径自愈；无法读取、无法备份、磁盘/权限等 I/O 错误仍不能安全覆盖，需用户按错误路径修复，未新增通用存储错误面板。

验证：`test:legacy-config` 由 15 增至 **24 组**，包括 BOM 值/未知字段保留、读不改字节、无误备份、严格默认及错误类型开关、四写入口的字节级私有备份、备份先于提交、坏日志处理、准备/备份各阶段/最终 rename 失败、外来备份碰撞、无效/异步 updater 不触发恢复、单文件符号链接语义，以及实际 App 处理器的保存/发现错误可见、HTML 转义、输入保留和重试。这些 App 用例是源码组件/桥接替身测试，不冒充完整缺 Pi 实机 UI 验收。

正式 core **18 + 4** 环境继承：实际生产服务通过旧 IPC 读取带 BOM 的配置、保留未知字段，再将损坏来源备份后保存 Pi 路径，后续 pins/layout 可继续保存；没有启动 Pi backend 或生成新状态文件。完整隔离基线 **29/29**、正式产物真实 Pi+loopback **11 组**、私有旧 GUI/v2 smoke **13/13** 通过，完成标记/当前产物哈希核对。修正了测试加载器将局部泛型箭头按 TSX 解析的语法歧义，采用等价函数声明，未放宽生产门控或改加载器。已有 SSR 警告保留；故障测试的配置备份日志和 stdout 截断诊断为预期输出。

评审修正报告：
- `.pi/verification/multi-agent-baseline/2026-12-03T00-34-44-784Z/`
- `.pi/verification/pi-environment/2026-12-03T00-41-44-322Z/`
- `.pi/verification/pi-backend-native/2026-12-03T00-41-44-344Z/`
- `.pi/verification/pi-backend-smoke/2026-12-03T00-41-44-317Z/`

本次修正按用户要求 amend 进 5.1 的本地 commit（替代 a083802），不合 main、不推送/发布。未改变真实用户配置，所有恢复和故障注入使用自有隔离根；5.2–5.7 及正式包/跨平台实机/外部模型质量/真实 Dev Tunnels 仍未验收。

## 20. 第 5 阶段进行中：已实现 5.2 新状态文件与 AgentLayoutState

### 新格式与所有权

- 新共享类型 `src/shared/agent/layout.ts`：`AgentLayoutSession` 以 `agentBackendId/profileId/cwd` 描述一个标签，可选 `reference` 为 `AgentPersistentReference`，且必须与本条目的后端/profile 相同（同一会话不换 Agent 后端）。cwd 不是会话身份；没有 reference 表示明确新建，已保存 reference 恢复失败不得伪装成新会话。旧 `LayoutState`（`{ cwd, sessionPath }`）保持原样，契约 tsc 检查确认旧形状不能当作新条目。
- 新模块 `src/main/config/agentStateStore.ts` 只负责 `userData/spi-agent-state.json`：`schemaVersion: 1`、`local.layout`、`local.pinned`（引用三元组）、`remote.<hostId>.layout`。远程窗口的 pins 仍来自 host 自身，客户端只按 host 保存布局。只有作为对象键的 host ID 使用受限字符集（排除 `__proto__` 类键）；后端 ID 与 profile ID 和注册表共用 `isAgentBackendId/isAgentProfileId`，locator 为任意非空字符串（见下方评审修正）。layout 保存与旧格式一致，按已知字段快照替换并保留已存的未来布局键；pins 按后端/profile/locator 精确匹配切换；`forgetRemoteHost` 只删该 host。
- 文件中不存在 Pi/Node 可执行路径或 command/args/env；调用方传入未知键（含 `piPath/nodePath`）直接拒绝。`agentBackends.pi` 元数据属于 5.3，本轮未写。

### 损坏、版本与旧数据隔离

- 读取返回 `missing/ready/invalid/unsupported-version/unreadable`，不把损坏或更新版本当作空默认值；读缺失文件不建目录。写入复用 5.1 的同步原子事务，但始终使用严格默认：坏 JSON/UTF-8/非对象根、缺少或非法 schemaVersion、已知字段类型错误均拒写，不备份、不重建、不记录正文；`schemaVersion` 大于 1 只报告版本号，绝不被本版本覆盖。合法 BOM 可读；已有空对象 `{}` 无可恢复状态（5.4 评审后仅协调器可初始化，普通写入拒绝）。已存条目中同 schema 的额外字段读取时容忍。
- 新文件与 `spi-config.json`、`spi-remote-hosts.json` 互不读取、不写穿：新写入不改旧文件字节，旧写入口（含旧版写坏自己的文件）不改新文件字节和读取结果。本轮未实现导入（5.4）、旧键变化提示（5.5）或 catalog（5.6）。
- 正式入口尚未接入：测试断言 `src/main/index.ts` 依赖图包含 legacyGuiConfig 而不含 agentStateStore/layout。到第 7 阶段整体切换前，正式布局、pins 和远程 layouts 仍走旧路径。

### 验证与证据

- 新增 `npm run test:agent-state`，**15 组**：import/create 零 I/O 与依赖图、正式入口未接入、缺失读取零创建、首次私有写入、本地/多 host 隔离与 forget、pins 精确身份、未知键保留与快照替换、非法输入（含旧标签形状/Pi 路径字段/原型键/循环对象）、17 类损坏文档、更新 schema、BOM/空对象、不可读、新旧文件双向不写穿、序列化重入、rename 失败后保留原文并释放 guard。另以 5 处源码变异（去掉输入键白名单、版本上限、引用 profile 一致性、host ID 校验、pins 精确匹配）逐一确认对应用例会失败，随后恢复源码。
- 契约 tsc 检查增加旧标签形状不能赋给 `AgentLayoutSession`（契约 18 行通过）。完整隔离基线 **30/30**（新增 test:agent-state），legacy-config 24、core + 环境继承保持通过；正式产物真实 Pi + loopback **11 组**、私有 Xvfb 旧 GUI/v2 smoke **13/13** 通过。
- 本机 `/tmp` 已被清理，私有 Xvfb 按 §9 方式重新只下载解包到 `/tmp/spi-xvfb`。默认 `which pi` 得到的 `~/.local/bin/pi` 是指向托管启动脚本的符号链接，脚本解析链接时调用 `readlink`，而 runtime-env smoke 的合成桌面 PATH 只含 `env`，Pi 以退出码 1 结束（报告 `2026-12-03T04-57-53-332Z` 保留）。改用同一托管安装的真实启动文件 `SPI_TEST_PI_PATH=~/.pi/agent/bin/pi` 后全部通过；这与 5.2 改动无关，未修改 smoke 或生产代码。

报告：
- `.pi/verification/multi-agent-baseline/2026-12-03T04-55-10-628Z/`
- `.pi/verification/pi-environment/2026-12-03T04-55-51-331Z/`
- `.pi/verification/pi-backend-native/2026-12-03T04-59-11-818Z/`
- `.pi/verification/pi-backend-smoke/2026-12-03T04-59-21-723Z/`

本轮只实现 **5.2**，按用户要求创建新的本地 commit（a73498e），不 amend 5.1、不合 main、不推送/发布。

### 5.2 评审修正：profile ID 与 locator 按值校验，与注册表同一规则

评审指出 a73498e 把对象键的字符限制套用到了 profile ID：`AgentProfileId = string`，注册表只要求非空、不重复，`工作`、`account:personal`、`work profile`、`_private` 等可注册并创建会话的 profile 却不能保存布局/pins，文件中含这类引用时整份文档被判为 invalid、无关更新也被拒。复现成立。

- `shared/agent/types.ts` 新增 `isAgentBackendId`（原注册表的 `^[a-z][a-z0-9-]{0,63}$`）与 `isAgentProfileId`（任意非空字符串）。注册表与持久层共用这两个函数：注册表行为不变（仅把 profile 的非空检查改为同时要求字符串，与类型一致）；持久层的后端 ID 从原先较宽的字符集收紧到注册表规则，profile ID 放宽为任意非空字符串。
- locator 契约上只由所属后端解释，同理放宽为任意非空字符串（不再拒绝 NUL）；cwd/selectedDir 仍是路径，继续拒绝空串和 NUL。只有远程 host ID 作为对象键，保留受限字符集。
- 测试：test:agent-state 增至 **16 组**，新增与真实注册表的逐项等价矩阵（11 个后端 ID × 11 个 profile 值，注册表接受 ⇔ 可存，拒绝 ⇔ 不可存），以及含非键形 profile 的已存文档可读且无关更新可写。契约测试新增“注册 → 会话 → 本地/远程布局与 pins → 读取”往返（含中文、冒号、空格、`_private`、`__proto__`、NUL、300 字符 profile），并反向确认注册表拒绝的后端 ID/空 profile 也不能保存；测试后端仅增加可选 profiles 构造参数，默认值不变。将 profile 校验临时改回旧规则后两组新用例均失败，随后恢复。
- 验证：完整隔离基线 **30/30**（agent-state 16、契约 19 行、legacy-config 24、core + 环境继承）、正式产物真实 Pi + loopback **11 组**、私有 Xvfb 旧 GUI/v2 smoke **13/13**（`/tmp` 再次被清理，Xvfb 按同样方式重新解包；Pi 仍用 `~/.pi/agent/bin/pi`）。

评审修正报告：
- `.pi/verification/multi-agent-baseline/2026-12-03T16-39-30-408Z/`
- `.pi/verification/pi-environment/2026-12-03T16-40-10-996Z/`
- `.pi/verification/pi-backend-native/2026-12-03T16-41-10-429Z/`
- `.pi/verification/pi-backend-smoke/2026-12-03T16-41-20-304Z/`

本修正按用户要求 amend 进 5.2 的本地 commit（替代 a73498e），不合 main、不推送/发布。未接触真实用户配置；5.3–5.7 及正式包/跨平台实机/外部模型质量/真实 Dev Tunnels 仍未验收。

## 21. 第 5 阶段进行中：5.3–5.5 元数据边界、显式迁移与只读变化提示

本工作包按用户要求一起实现、创建一个新的本地 commit，不 amend 5.2。新增模块不在正式入口依赖图中，不在 import/构造/startup 时读取真实配置；所有调用与故障注入只在自有临时目录进行。正式活动布局、pins、远程布局仍走旧路径，不提前切换 renderer/preload/IPC/v2。

### 5.3：Pi 元数据不是第二个启动配置

- `shared/agent/persistence.ts` 定义 Pi 元数据、来源摘要/导入记录和非阻塞提示 DTO。`agentBackends.pi` 仅允许 `{ profileId: 'default', source: 'legacy-gui-config' }`，由 `savePiMetadata` 校验并原子写入；所有读写也拒绝已存 Pi 条目中的未知字段，包括 path/piPath/nodePath/command/args/env/缓存 invocation。不通过新配置加载后端、发现入口或修改 Pi 设置。
- Pi/Node 可执行路径仍仅以旧 `spi-config.json` 的 `piPath/nodePath` 为唯一持久来源；解析后的启动参数不写入新文件或迁移备份。保存元数据保留其它 root/backend/layout/pins/remote 数据。

### 5.4：显式只读导入、私有备份、一次性创建

- `createLegacyAgentImport(userData)` 只构造实例；显式 `importOnce()` 才读来源并尝试首次迁移/初始化。**普通写入必须已有有效初始化记录**，缺失文件/空 `{}` 都拒写，不靠调用方自觉排序；只有协调器能初始化这两种情形。已有有效记录的新文件优先；非空但无记录的文件保留原文，import/check/普通写均明确拒绝并报告 `initialization-required`，不隐式合并或覆盖。损坏/不可读/更新 schema 返回 `state-unavailable`；两来源均缺失也原子提交 `outcome:'no-source'` 和空来源摘要（无迁移数据，不生成备份），之后才允许普通写入；任一来源损坏/不可读/已知字段非法时默认整体拒绝。需要继续时可显式 `importOnce({ skip: ['gui'] })`（也可选 remote），只允许跳过当前 invalid/unreadable 的整份来源，完成初始化后普通写入可用；正常来源仍完整导入/备份，不从坏来源抢救部分字段。
- 直接读取严格 JSON 检查结果，不调用会按本机 `existsSync` 裁剪远程/Windows 路径的旧 `loadLayout()`。只选本地 layout/pinned 和远程 layouts；布局转成 Pi/default，cwd/locator 原样保留、不 resolve/猜目录/探测存在性。同 cwd 的不同引用不合并，缺引用保持明确新建语义；非法保存的 sessionPath 拒绝导入，不偷偷转成新会话。host 按原 ID 隔离，不复制配对 hostKey、地址、凭据或无关设置。
- 来源摘要为规范化迁移字段的 SHA-256；对象键序/JSON 格式/BOM、pins 的顺序/重复不影响摘要，标签顺序和 host 所有权影响摘要。缺失来源有空投影摘要；仅创建含无关设置的旧文件不误报。已知字段缺省与显式值保留各自语义，不以文件 mtime 或可执行路径判定变化。
- **备份范围是白名单迁移数据快照，不是旧配置全文或原字节副本**：`spi-agent-state.legacy-<uuid>.json` 保存规范化 local/remote 与来源摘要（format/version 标识），源文件原字节始终不动、仍保有未导入的未知字段。备份不复制启动路径、配对身份或无关私密设置。备份先完整发布，再复核来源摘要，最后将布局/pins/metadata/`legacyImport` 完成记录一次性写入目标；记录含 version、两来源 status/hash、outcome；`imported` 带受限 sibling backup 文件名，`no-source` 不带备份且要求两来源均 missing。显式跳过为 `skipped-sources`，对应来源只记 invalid/unreadable、不伪造 sha256；若另一来源 ready 则保留其完整迁移数据并要求备份，所有现存来源均跳过时不创建数据备份。不存绝对配置路径。最初 a08ccde 的无 outcome 但具有合法备份的 v1 记录仍按已导入读取，不触发重导入/自动重写。
- `atomicJson.createJsonObject/initializeJsonObject` 与旧更新共用同文件/目录别名 guard；prepare 可取消，异步误用拒绝并观察 rejection。私有 `wx/0600` 临时文件 write/fsync/close 后，**缺失目标**通过同目录 hard link 独占发布，晚到目标不覆盖；备份始终只用 create-only。初始化**已有空 `{}`**时，共用 guard 下准备完整文件、发布前复核目标仍为空，再用 rename 原子替换；非空/畸形或准备期间发现新状态的目标不覆盖。清理仅限自有临时名。文件系统不支持 hard link 时缺失文件/备份创建失败关闭；空文件替换与普通同步更新一样不提供跨进程 CAS，这不是跨进程锁，也不允许两个版本并行共享 userData。
- 备份失败不创建目标/完成标记；备份完成后来源改变或目标发布失败时，保留完整快照供排查/恢复，原缺失/空文件不变，可显式重试。无自动重试、无部分提交的完成标记；普通新状态读写也严格校验导入记录。**每次显式重试使用新 UUID，反复失败会累积完整迁移备份，当前无自动回收**。应先停止其它版本/写入者；确认初始化结果与仍被记录引用的备份后，可在应用关闭时手动归档或清理无引用快照，不要删除当前 `legacyImport.backupFile` 指向的备份。

### 5.5：检测/关闭提示不改新文件，不追认旧改动

- 显式 `checkForChanges()` 复用导入时的规范化与摘要规则；分别返回 `legacy-source-changed/missing/invalid/unreadable/not-imported`，非阻塞 DTO 固定 `blocking:false, action:'continue-new-state'`。调用方应说明“继续使用新版状态，旧版改动未导入”。无初始化记录返回明确的 `state-unavailable/initialization-required`，不静默返回 `not-imported`；`no-source` 基线日后出现有效旧迁移数据仍会提示变化。显式跳过的来源继续报 invalid/unreadable，被删除时报 `legacy-source-skipped-missing`（从未导入，不与已导入来源缺失的 `legacy-source-missing` 混用），修复可读后持续返回 `legacy-source-not-imported`，不重新导入、合并或前移基线；提示可在本进程关闭，下次进程仍检测。新状态自身损坏不伪装成可用空状态。
- `dismiss(source)` 仅在当前协调器实例/进程内存隐藏对应来源提示，不写任何配置、不改摘要/完成记录；重建实例/下次进程仍可检测。比较、重复检测、关闭提示、检测到变化后再次调用 importOnce，均不改新文件或备份字节、不重导入/合并/覆盖。
- **本阶段交付提示核心/DTO与独立宿主测试，不声称已有真实 GUI 提示**。正式启动时机、renderer 非阻塞展示、中文说明/i18n 与 IPC 接线留在第 7 阶段整体切换，避免因迁移提示提前接入新持久层。

### 初始验证与边界（a08ccde；初始化顺序评审修正见下）

- `test:legacy-agent-import` **23 组**：import/create 零 I/O 与生产依赖图排除、缺失、单来源、中文/Windows/相对/别名路径、已存新文件优先、异常来源/目标、BOM/无关字段/mtime/规范化摘要、新→旧→新、host/实例隔离、提示关闭/重启、完成记录校验、备份顺序及 open/write/fsync/link 故障、外来备份/临时名碰撞、晚到目标不覆盖、备份期间来源变化、异步误用和同文件/目录别名重入。
- `test:agent-state` **17 组**，新增 Pi 元数据白名单/已存畸形字段拒写；旧配置 **24 组**和 Agent 契约 **19 行 PASS**保持通过。完整隔离基线 **31/31**（含 typecheck、安全/隐私、18 formal core + 4 实际环境继承和 build）；正式产物真实 Pi+loopback **11 项**；私有 Xvfb 旧 GUI/v2 smoke **13/13**。已有 React SSR useLayoutEffect 警告、受控尾流截断诊断保留。
- 报告：
  - `.pi/verification/multi-agent-baseline/2026-12-03T23-38-13-322Z/`
  - `.pi/verification/pi-environment/2026-12-03T23-38-55-993Z/`
  - `.pi/verification/pi-backend-native/2026-12-03T23-39-08-402Z/`
  - `.pi/verification/pi-backend-smoke/2026-12-03T23-39-18-438Z/`

下一项为 **5.6 聚合 catalog 与 Pi 权威会话根目录/安全定位**，随后完成 5.7 整阶段验收。本轮已覆盖相关 5.7 迁移往返子集，不提前勾选全部 5.7。仅在重构分支创建一个本地 commit，不合 main、不推送/发布；正式安装包、跨平台实机、外部模型质量、真实 Dev Tunnels 和第 7 阶段 GUI 展示仍未验收。

### 5.4 评审修正：初始化决定必须先于普通写入

评审 P2 成立：a08ccde 的普通 saveLayout/togglePinned/savePiMetadata 可先建无导入记录的文件，导致 importOnce 返回 existing-state、check 返回 not-imported，旧 pins/标签被静默跳过。先用新增回归复现 `Missing expected exception`，失败证据保留 `.pi/verification/agent-state-initialization-review/before.log`。

- 存储在共用事务内部验证有效初始化记录，缺失/空/非空无记录时普通写一律拒绝；forgetRemoteHost 也不能绕过。没有自动先写后导入、没有将被拒快照排队重放。read 可只读检查未初始化文件，不能把 schema 合法等同于初始化完成。
- 协调器仅初始化缺失/空 `{}`；no-source 也持久化成功决定。非空无记录文件不猜测它是旧数据还是新数据，保留原文并明确报 initialization-required，需显式人工处理，不自动合并。旧版有效导入记录保持兼容。
- 新增回归覆盖抢先自动保存/另一实例、缺失/空目标的全部普通写入口、no-source 与 idempotence/来源日后出现、异常来源不放行、空文件 rename 失败保留原文/显式重试、准备期间目标新增状态不覆盖，以及旧记录兼容；正常存储/契约测试改为显式初始化后再写，保留原有错误与字段保留断言。
- P3 已登记第 7 阶段：新 GUI 在初始化和布局恢复完成后才自动保存；切换后 RemoteClientService.forget/配对/连接元数据写入须保留旧 layouts，只更新新状态 host 布局，增加不触发来源误报的回归。本次不修改当前正式 v2 逻辑。
- P3 备份累积已在上方保留策略明确：显式失败重试可能增加 UUID 快照，无自动清理；不擅自删除恢复证据。

评审修正验证：`test:legacy-agent-import` **29 组**、`test:agent-state` **17 组**、旧配置 **24 组**、契约 **19 行 PASS**；完整隔离基线 **31/31**（含 typecheck、安全/隐私、18 formal core + 4 环境继承）；正式产物真实 Pi+loopback **11 项**；私有 Xvfb 旧 GUI/v2 smoke **13/13**。新初始化/导入行为由独立模块测试覆盖，真实 Pi/GUI 回归只证明当前旧生产入口未回退，不冒充第 7 阶段迁移 UI 验收。报告：
- `.pi/verification/multi-agent-baseline/2026-12-04T00-16-16-802Z/`
- `.pi/verification/pi-environment/2026-12-04T00-16-58-290Z/`
- `.pi/verification/pi-backend-native/2026-12-04T00-17-40-537Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T00-17-50-420Z/`

本评审修正按用户要求 amend 进 5.3–5.5 的同一个本地 commit（替代 a08ccde），不改 5.2、不合 main、不推送/发布；正式新持久层/GUI 仍未接入。

### 5.4 来源异常评审修正：显式跳过后继续，不伪装已导入

新的评审 P2 成立：f46e049 用初始化记录保护普通写入，却只在来源正常或缺失时提供完成决定，导致坏来源永久挡住新状态写入。先加入“显式跳过坏来源后应可写且持续提示”的回归，旧实现仍返回 source-unavailable，失败证据保留 `.pi/verification/agent-state-skip-review/before.log`。

- `importOnce(options?: { skip?: readonly ('gui' | 'remote')[] })` 增加显式选择。默认行为仍严格拒绝全部未选择的异常来源；只选一项而另一项也异常时返回剩余 source-unavailable，不做半次提交。dismiss 只隐藏提示，不能授权跳过；跳过参数不会从配置/环境自动加载，也不会在初始化失败后记住并自动重放。
- 只能跳过**当前** invalid/unreadable 来源（包括严格字段非法、无法解释的远程新 schema）。缺失或已恢复正常来源返回 `skip-not-applicable`，要求刷新并重新正常导入，避免陈旧确认丢弃有效旧数据。未知来源名/额外参数/非法选项在 I/O 前拒绝。新目标损坏、更新版本、非空无初始化记录等保护不受 skip 影响。
- 成功返回 `initialized-with-skips`、已跳过来源列表和可选备份名；目标原子保存 `outcome:'skipped-sources'`，坏来源仅记分类，不存原文、伪造摘要或有效字段前缀。正常来源仍完整转为 Pi/default 并先备份；无正常来源可导入时不创建数据备份。旧文件字节始终不变。
- 普通写入仅在完整目标/有效记录发布后放行。记录校验要求 skipped-sources 至少含一个不可用来源；另一来源 ready 时必须有合法备份名，否则不得带备份。坏来源携带 sha256、伪装 imported/no-source、记录不一致均拒写。备份/目标提交失败仍保持原写入门控，重试需重新显式选择。
- 复用来源复核：准备期间跳过来源恢复或分类改变、正常来源内容改变，均中止初始化，不提交过期决定。完成后 checkForChanges 持续给对应非阻塞 invalid/unreadable/missing 提示；来源修复后给 `legacy-source-not-imported`，明确旧数据尚未导入而新状态可保存，不重导入或改写基线/备份。仅实例内 dismiss，重建后再次提示。
- GUI 的选择/确认及本地化在第 7 阶段接入，已登记 plan/design；本轮不更改当前正式 renderer/preload/远程服务，不用模块测试冒充真实 GUI 已提供“跳过”按钮。

本轮验证：`test:legacy-agent-import` **38 组**（含坏 JSON、严格字段非法、未来远程 schema、两来源不可读/混合、缺失/空目标、无部分字段泄漏、持续提示/修复/重启、过期确认、非法选择、失败显式重试及记录一致性）；新状态 **17 组**、旧配置 **24 组**、契约 **19 行 PASS**。完整隔离基线 **31/31**、18 formal core + 4 环境继承、正式产物真实 Pi+loopback **11 项**、私有旧 GUI/v2 smoke **13/13** 通过。新跳过路径由独立模块测试覆盖，生产 smoke 不冒充第 7 阶段确认 UI 验收。报告：
- `.pi/verification/multi-agent-baseline/2026-12-04T03-26-06-066Z/`
- `.pi/verification/pi-environment/2026-12-04T03-26-48-908Z/`
- `.pi/verification/pi-backend-native/2026-12-04T03-27-16-648Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T03-27-26-568Z/`

本轮来源异常评审修正按用户要求 amend 进 5.3–5.5 的同一个本地 commit（替代 f46e049），不改 5.2、不合 main、不推送/发布。

## 22. 第 5 阶段收尾：5.6–5.7 catalog、Pi 历史路径及往返验收

### 标准聚合与旧界面共用内核

- 新增 `agents/agentCatalog.ts`：AgentManager 持有本地主机 catalog，按已注册后端/profile 聚合；条目附带 host，不以 cwd、文本、原生 ID 去重。list/resolve/rename/delete 只调用所属后端的语义端口，不导入 fs/path、不解释 locator、不启动后端或加载插件。请求和回传引用均重验 owner/profile；错 host、未知 profile/backend、错误端口归属拒绝，未知原生异常转成 code-only unavailable。resolve 只委托后端规范化不透明引用，不是任意文件访问 API。
- Pi 后端提供 catalog，`sessionHistory.ts` 统一负责目录上下文、扫描、文件授权、锁、引用别名及回收站准备。旧 `sessions:*` 与 pins IPC 仍用旧 DTO/权限/v2，但已改用同一个历史服务；生产入口删除错误推算的 `paths.piSessions`，不再把 GUI home 或 metadata 路径当作原生权威根。core 测试宿主显式选择历史沙箱，native 环境仍保持继承，不反写环境或 Pi 配置来强迫目录对齐。
- catalog 列表和离线名称不启动 Pi、不发 prompt；活跃会话名称仍通过同一 owner 的原生 set_session_name，原有过渡状态检查不减弱。回收先停止匹配 writer，再调用宿主 trash；失败保留退出标签/队列供显式恢复。聚合层/后端关闭后拒绝新 catalog 请求。没有新增 agent:* IPC 或远程路由，标准消费者切换仍属第 6–7 阶段。

### 权威目录与兼容行为

- `sessionPaths.ts` 只读对齐所选 Pi 的 getAgentDir/normalizePath 和启动选择规则：CLI --session-dir > PI_CODING_AGENT_SESSION_DIR > 项目 sessionDir > 全局 sessionDir > 默认目录；项目 null/空值清除全局值。相对 Agent/session/settings 路径以**原生启动 cwd**解析：POSIX 尝试 realpath 以匹配子进程的物理 cwd，win32 仅字符串解析、保留 junction/subst/映射盘的逻辑命名空间，不把文件授权所需的 realpath 套用到 bucket slug 或头部 cwd 过滤。支持 tilde、file URL；Windows 形式包含 ~\\、MSYS/Cygwin/WSL drive 和 UNC（平台实测边界见下）。设置按 Pi 的 UTF-8/BOM/失败空层行为只读解释，不实例化可能创建锁的 SettingsManager，不迁移或改写设置。
- 默认布局为 sessions/<encoded-cwd>/*.jsonl，自定义目录为直接 *.jsonl；不递归猜任意后代，也不把自定义目录误加 encoded-cwd。默认 bucket 按 Pi 规则不额外过滤头部 cwd；普通自定义平铺目录按头部 cwd 过滤，显式指定原生默认 bucket 仍保留 Pi 的例外。近期列表兼容旧目录名、跨平台 Windows cwd 头部，不能凭目录名猜 host/profile 或丢弃合法历史。
- 授权根来自当前启动上下文及已知 cwd 的只读设置。query/open 记住有界工作区上下文（256）；可信**新原生会话**返回的实际文件目录可补充包装器隐藏的目录证据（256）。普通保存引用/扫描文件头不能反向授权新根，默认 bucket 也不会因观察而变成可跟随链接的任意平铺根。目录集合仅内存，不写配置，不枚举全文件系统寻找未知项目；全局 recent 只覆盖当前/已知上下文，未知项目自定义目录需提供 cwd。任意包装器的隐藏参数在没有上下文或新原生观察前不能安全离线猜出，不执行或解析任意脚本来推测。
- **发现范围与性能边界（评审 P3）**：cwd/原生观察集合不持久化。重启后，若固定引用所在的项目专属 sessionDir 尚未被当前/其它已知授权根覆盖，它不会自动出现在 recent 中，也不能仅凭 locator 授权删除；需先按该项目 cwd 扫描/打开（带 cwd 的布局恢复也会登记上下文）。目录树访问越多，后续作用域解析开销越高：每次扫描/变更前会重新推算当前/已知/观察 cwd，未被 CLI/env 覆盖时还要读全局/项目设置；扫描也会访问额外平铺根。当前只有集合上限与物理根扫描去重，没有每 cwd 的目录结果缓存。未来若需要优化，可增加内存缓存及设置变化失效，但必须覆盖环境/CLI/cwd/目录别名变化并保留变更前授权复验，不以性能优化复用过期权限；本轮不改变发现策略或增加缓存。
- 配置根/指向授权目录的父路径别名可解析，扫描按真实根/文件去重但保留全部已知别名授权入口。原始文件变更不直接跟随文件叶链接，根内部目录链接拒绝；规范化后的保存引用仍须通过实际根/头部校验。legacy pins 仅在读取显示/切换比较时规范化已有别名，读取不写文件，切换可移除原始别名且保留未知配置键。面向界面的 live PiState.sessionFile 也使用同一文件身份，不能让原生链接写法与规范化历史行并存；cwd 命名空间与文件身份是两种不同规则（修正证据见本节末）。

### 文件变更与保存引用

- 默认分组与自定义平铺分别校验允许层级；扩展名、普通文件、实际父路径和有效 Pi 头部都要匹配。首次有界读取最多 1 MiB 头部，不再用 8192 字节假设；目录扫描跳过链接和无效文件，无效的最新候选不遮蔽后续有效历史。标题仍限制前 2 MiB，后续原生 session_info 名称继续读取。
- 离线 rename 从经身份校验/NOFOLLOW（平台支持时）的文件描述符读取并追加原生 session_info，保留旧字节、UTF-8 和 parentId 链；完整尾记录没有 LF 也正确分隔。写前再验当前路径/身份，不拿另一个替换文件的内容继续追加。单条过大记录保守拒绝，不伪造成功。
- 新旧 catalog 入口共用规范路径锁。删除准备捕获 dev/ino/header ID/cwd，native 退出后重新授权并比对同名文件身份，才单次调用可信宿主回收站；不改成 unlink。外部同名替换导致拒绝，不回收替换后的文件。成功后旧界面按原规则尽力清理旧 pins/layout；无关的非法旧快捷配置不阻断回收，也不被擅自重置。
- 标准后端仅在历史实际存在后发布持久 reference；尚未落盘的新会话保持无引用。需要打开新 writer 的保存引用先验证文件存在、头部和授权范围；缺失/空/非法引用拒绝，不让 Pi 的 open() 将它初始化为新会话。验证至原生打开完成持有同一文件租约，避免本应用删除插入此窗口；已活跃原生绑定复用原 owner，不创建第二 writer。legacy 明确新建/旧 DTO 兼容路径保留。
- 上述是同进程锁、文件描述符与身份复验，不是跨进程文件锁、完整文件系统快照或无 TOCTOU 声明；外部同时替换目录/配置或直接操作文件不受全局事务保护。当前只注册 Pi/default 作为正式后端；其他 backend/profile/host 用独立契约样例验证，不声称新增真实后端/remote v3。

### 5.7 与初始验证证据（df24314；Windows cwd 修正见下）

- 新 `test:agent-catalog` **27 组**：无副作用与无通用 fs 依赖、路径优先级、合成 Windows/UNC/drive/别名、只读设置、平铺混合 cwd、相对路径、旧目录名/Windows 头部、链接/越界、头部上限、离线链、回收替换检测、锁、引用解析与恢复租约、host/backend/profile/不透明 locator 隔离、失败回收、新建未持久化、缺失/空/非法保存引用零 writer，以及新→旧→新和多 host/profile 引用保存。前序 `test:legacy-agent-import` **38 组**、新状态 **17 组**、旧配置 **24 组**共同覆盖损坏/缺失/更新 schema、显式跳过、摘要/提示/关闭不改字节和降级往返；不是把尚未实现的 UI 当作通过。
- `probe:pi-session-paths` 动态解析所选 managed/direct-JS Pi 包及实际 CLI 可达依赖图，不固定 chunk；在隔离 HOME 中加载该图导出的 SessionManager/SettingsManager，对照实际 CLI 选择表达式与 list/listAll，**16 项通过，0 模型调用**。报告绑定包版本、CLI 图及本适配器源码哈希。本轮所选包 1.7.0；这不是为其它版本虚构下限，也不是任意未知包装器的静态推断。
- 完整隔离基线 **32/32**（含 typecheck、安全/隐私、19 formal core + 4 原生环境继承和构建）；正式后端产物真实 Pi + loopback **17 项**，新增相对环境目录、包装器 CLI 覆盖设置优先级、原生/离线名称、回收前真实 writer 退出、越界拒绝及缺失保存引用不新建。native 的回收回调是自有沙箱中的受控 recycle 适配器，实际 Electron shell.trashItem 由正式 GUI session-actions smoke 验证。
- 私有 Xvfb 旧 GUI/v2 smoke **13/13**；session-actions 使用独立中文自定义平铺目录而非默认两层目录。现有 SSR useLayoutEffect 警告和受控退出尾流截断诊断保留，未放宽执行/交互门控。

最终报告：
- `.pi/verification/multi-agent-baseline/2026-12-04T06-20-18-395Z/`
- `.pi/verification/pi-environment/2026-12-04T06-21-02-049Z/`
- `.pi/verification/pi-session-paths/2026-12-04T06-08-16-119Z/`
- `.pi/verification/pi-backend-native/2026-12-04T06-21-07-024Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T06-21-18-218Z/`

第 5 阶段 5.1–5.7 实现/本轮门禁已齐，本检查点仍供用户 review；下一工作包为 **6.1–6.3 标准投影、首次历史/增量合并与 resync**。本轮按用户要求创建一个新的本地 commit，不 amend f048e34、不合 main、不推送/发布。新持久层/真实迁移提示与标准 GUI 仍留第 7 阶段整体接入；正式安装包、Windows/macOS 实机、真实外部模型质量和真实 Dev Tunnels 未验收。

### 5.6 评审修正：Windows cwd 不能用 realpath 改写

df24314 的异步 resolvePiSessionScope 无条件 realpath cwd，可能把 Windows junction/subst/映射盘改成另一驱动器或 UNC 路径，使默认 slug 和平铺头部 cwd 过滤偏离 Pi 的逻辑 process.cwd()。评审为源码/平台行为推断，非 Windows 实机复现；新增模拟异步 resolver 回归先从旧代码捕获了错误的 realpath 调用，证据 `.pi/verification/pi-windows-cwd-review/before.log`。

- win32 只 resolvePiPath，不调用 cwd 的 realpath；POSIX 仍保留物理 cwd 解析，缺失/离线 cwd 仍回退到字符串路径。设置文件拼接也使用上下文对应的平台 path API。文件/授权根的 realpath、链接拒绝、身份复验与锁都未移除。
- 新增 Windows 异步用例模拟 junction、subst 和映射盘转成物理路径，验证 realpath 零调用、默认 bucket 与 Pi 字符串 getDefaultSessionDirPath 公式一致、平铺 cwd 命名空间不变；另有 Linux/macOS 上下文模拟保护物理解析和 ENOENT 回退。这些不是 Windows/macOS 实机验收。
- 真实 Pi 对照脚本不再假定 Windows chdir 后 cwd 必为物理路径，改用实测 process.cwd() 驱动所有 SDK 样例，并增加异步 resolver 的 bucket 对照。当前执行平台仍是 Linux。
- P3 的已知上下文增长开销、重启后项目专属固定历史的可见/可操作范围已写入上方边界；暂不做缓存，避免引入授权失效问题。

修正验证：catalog 专项 **29 组**、完整隔离基线 **32/32**（含 typecheck、19 formal core + 4 环境继承）、当前 Linux 上的所选真实 Pi 路径/列表对照 **17 条**（0 模型调用）、正式产物真实 Pi+loopback **17 项**、私有旧 GUI/v2 smoke **13/13** 全通过。Windows 映射盘/junction/subst 与 macOS 分支仅模拟覆盖，未宣称实机验证。报告：
- `.pi/verification/multi-agent-baseline/2026-12-04T14-01-03-300Z/`
- `.pi/verification/pi-environment/2026-12-04T14-01-47-842Z/`
- `.pi/verification/pi-session-paths/2026-12-04T13-55-34-895Z/`
- `.pi/verification/pi-backend-native/2026-12-04T14-01-53-040Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T14-02-04-338Z/`

本评审修正按用户要求 amend 进 5.6–5.7 的同一个本地 commit（替代 df24314），不改前序提交、不合 main、不推送/发布。

### 5.6 评审修正：live、历史行与 pins 使用相同文件身份

2414039 仍将 Pi 报告的链接路径直接放进 live state，而扫描和 pins 已规范为真实路径，导致 renderer 的 sameSession 不能将二者合并。先用默认 ~/.pi 链接、~/.pi/agent 链接及显式 Agent 根链接的组合回归复现，旧实现初始 live reply 与实际目录中的路径不同；证据 `.pi/verification/pi-live-file-identity-review/before.log`。

- 选择主进程统一状态视图，而不是放宽 renderer 匹配或只按原生 ID 合并（复制的历史文件仍是不同身份）。PiManager 初次 open、getState、健康重同步、恢复回复/事件和压缩快照的 sessionFile 均复用 owner 跟踪的规范文件键；状态视图是副本，不改原生回包对象，也不递归改写原生事件/消息正文。启动 cwd、环境、执行/交互门控和原生命令内容保持原有语义，只有等价文件定位表示统一。
- 兼容副作用：renderer 正常保存旧格式布局时直接取 state.sessionFile，因此 layout.sessions[].sessionPath 后续会保存规范真实路径，而不再保留 Pi 的链接路径写法；旧布局结构不变，旧版仍可读取并打开同一历史。这不是批量迁移或读取时改写，只在之后常规保存布局时发生。
- 规范文件键在文件尚未落盘时通过已存在的真实父目录确定，避免初始 UI 先保存链接路径、写出文件后历史行才变成真实路径。此阶段不会创建缺失文件、发布尚未落盘的持久引用或重放任务。
- `canonicalPiFilePath` 仅用于文件身份，owner/同步 pins 与扫描的 promises.realpath 使用同一 native realpath 实现家族；补充模拟旧同步遍历保留别名而 native 返回真实路径的差异用例，避免 Windows 根别名仍混用不同路径表示。Windows cwd 的逻辑命名空间规则完全不动，文件/根授权、叶链接拒绝、共享锁和身份复验未放宽。
- catalog 专项由 29 增为 **31 组**。组合回归覆盖未写文件的初始回复、落盘后的查询/目录/近期/pin 键、真实 renderer sameSession/sessionRows 单行/liveId，以及健康、压缩、恢复快照；断言原生路径和 cwd 未被视图改写。
- 正式产物 native 增至 **19 项**：在实际 Agent 根符号链接下，直接 RPC 仍报告链接写法，owner 输出真实文件身份，目录/近期/pin 一致，健康/压缩快照也一致。私有 GUI session-actions 使用链接的中文平铺历史根，通过真实 pins API 保存原始别名、读取规范路径，并实际断言目录/近期只有一条已打开且置顶记录；不是仅用 helper 或假 UI 验证。

最终修正门禁：完整隔离基线 **32/32**（含 typecheck、19 formal core + 4 环境继承）、当前 Linux 的真实 Pi 路径/列表对照 **17 条**（0 模型调用）、正式产物 Pi+loopback **19 项**、私有旧 GUI/v2 smoke **13/13** 通过，完成标记/产物/Pi 图/适配器哈希核对。Windows 映射盘/junction 的文件身份差异仅模拟覆盖，未宣称 Windows/macOS 实机通过。报告：
- `.pi/verification/multi-agent-baseline/2026-12-04T15-33-51-216Z/`
- `.pi/verification/pi-environment/2026-12-04T15-34-35-797Z/`
- `.pi/verification/pi-session-paths/2026-12-04T15-34-39-608Z/`
- `.pi/verification/pi-backend-native/2026-12-04T15-34-42-951Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T15-34-54-253Z/`

本轮 live/catalog/pin 身份修正按用户要求 amend 进 5.6–5.7 的同一个本地 commit（替代 2414039），不改前序提交、不合 main、不推送/发布。

## 23. 第 6 阶段进行中：6.1–6.3 标准 owner 投影与只读重同步

按用户要求将 6.1–6.3 作为一个工作包实现，并创建新的本地 commit 供评审。**没有新增 `agent:*` IPC、preload API、renderer 消费者或 v3；旧 GUI/v2 仍走 LegacyPiFacade。** 第 5 阶段门禁及本组实现完成，不等于用户对 M2 的整体验收；6.4–6.6 仍未实施。

### owner 与同步契约

- 新增主进程 `SessionProjection`，由 AgentManager 的内部会话绑定持有。快照包含身份/cwd、lifecycle/transport/execution/task/compaction/retry、能力、历史和当前消息/块/工具、待处理交互、现有 GUI outbox、automation、synchronization、generation/revision 及最近公开通知。它不是另一个原生 writer、任务队列或交互应答仲裁器。
- generation 由 manager 每次绑定分配，回调和在途读取绑定具体 entry；关闭后重绑会增长，旧 owner 的事件/回包不能改变新 owner。同一宿主的 GUI runtime ID 全局唯一：不同 backend/profile 冲突时在创建前拒绝，而不是串用；backend/profile 也进入标准事件头，replica 拒收其他范围事件。独立宿主可以有相同 runtime ID/cwd。
- outbox 直接观察原有 MessageQueue，保留 version、编辑 revision、暂停状态和真实图片。读取/重同步不创建第二条可编辑队列，不把 nativeQueue 当 GUI outbox，不凭快照补造图片或重发队列。
- automation 区分 `enabled`（会话 opt-in）、`available`（可信组合提供的能力资格）、`effective`（当前投影视图可用且连接/生命周期就绪）。安全能力降级时，标准快照/事件明确表示“选中但不可用”；Pi 在发布后续状态前先发布变化后的能力。它不替代每次真实请求的 UI、Stop、hold、健康、generation 和一次性应答门控。Pi 生产声明仍为静态；标准 GUI 展示接入留第 7 阶段，不宣称旧 GUI 已完成动态体验。
- `previousRevision` 明确事件覆盖边界；仅相邻、同 owner/同工具/同父块的累计 running 工具快照允许合并，并带 `coalesced: 'tool-progress'`。工具终态、消息增量、交互和生命周期不能这样跳过。backend sequence 与 owner revision 是两个不同游标。
- owner 的 backend 补事件缓存、标准事件回放缓存以及 replica 的事件缓存均默认限制为每会话 256 项/2 MiB。缓存不能覆盖旧快照之后的事件时返回 overflow/resync；不因合法进度合并误报丢包。公开通知最多保留最近 128 条，与聊天历史和私有控制帧分离。完整当前历史不是原始事件日志，也不因缓存限额截断。
- 通知派发隔离消费者异常，并维持重入时的 FIFO revision 次序。正常内容增量按稳定父子 ID 更新，不为每个 token 重发/复制整个历史；原生累计 partial 已包含当前 delta 时不能再追加一次。标准块替换携带可见位置，pending 工具参数随参数块完成更新。模型错误仍重建为 code-only DTO。

### Pi 历史响应边界

- 新增仅适配器内部可用的 `readAtBoundary`：在对应 RPC response 的完成回调内同步捕获，早于同一 stdout chunk 中紧随其后的事件。旧 `getState/getMessages` 对外行为不改，状态读取仍保留 owner/关闭复验、规范文件身份和健康恢复。没有假实现的生产 fallback。
- `get_messages` 的已提交历史不能清掉未提交的 assistant 文本/思考/多块输出；执行完成但尚无提交 toolResult 的实际工具输出也保留。随后原生结果或完整历史替换才作权威覆盖；`agent_end` 仍不等于 task settled。
- 首次历史与缓冲事件按 sequence/响应边界及原生身份、出现次序合并，**不按文本去重**。相同文字、同时间戳的不同出现仍有独立投影 ID；普通重复读取保持 ID。若缩减/分支后的历史无法证明保留的是哪个碰撞原生身份，权威完整替换会退役这些有歧义的旧投影 ID 并分配新 ID，而不是把另一条消息冒认成旧实例。
- 原生 RPC 没有“历史计算时”的独立 cursor，因此不将响应帧误当作所有 Native 内存变更的线性化证明。请求期间刚完成、但返回历史尚不含的消息会保留；活动/刚完成消息与返回历史发生不可证明的身份重叠时显式 conflict。压缩/权威健康历史在读取期间改变结构也 conflict。原生自动压缩结束发出 `history-changed` 失效信号，手动压缩随后的完整历史替换可恢复；缺失流父节点时不能在活动快照中假称输出完整。
- owner 用有界缓存重放**快照游标之后的标准状态变化**，不是重放用户操作。纯 `AgentSessionReplica` 只有快照读取 thunk，没有提交/取消/回答/恢复端口；断线使旧快照租约失效，冲突/缺口/溢出要求只读 resync。每次显式 resync 只读一次，无模型重试、操作重放或隐式重开；实际界面触发和错误本地化属于后续 API/GUI 工作。

### 验证及边界

最终门禁：完整隔离基线 **33/33**，含新 `test:agent-projection` **20 组**、Pi backend/conversion **59 组**、runtime **15 组**、catalog **31 组**，以及正式 core/环境继承、持久化/迁移、旧远程与生产构建。测试替身显式实现私有帧读取，不通过放松生产边界兼容旧 fake。

构建产物 + 真实选定 Pi 1.7.0 + 隔离 loopback **21 项**：包括真实 SSE 暂停期间读取两次活动快照，验证完整 partial、稳定 ID 和零新增模型调用；另经实际 manager 标准绑定验证唯一 writer/outbox、完整 owner 快照，并在该真实 owner 中注入声明降级，确认所有后续标准状态事件明确不可用。未修改真实用户配置、未调用外部模型或 Dev Tunnels。

私有显示上的旧 GUI/v2 smoke **13/13**，证明旧路径未回归；这**不是**标准 GUI、标准 preload/IPC 或 v2 对未来新入口的拒绝验收。真实 Pi 路径/列表对照 **17 条**（0 模型调用）继续通过。Windows/macOS 实机、安装包和真实服务商质量不在本组证据范围。

最终报告（本地忽略目录）：
- `.pi/verification/multi-agent-baseline/2026-12-04T17-05-58-296Z/`
- `.pi/verification/pi-backend-native/2026-12-04T17-06-51-698Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T17-07-03-370Z/`
- `.pi/verification/pi-session-paths/2026-12-04T17-08-40-365Z/`

后续工作包仍为 6.4–6.6：所有新 invoke/send 显式 `{ remote: false }`，标准事件只走本地 emitter；正式 core/preload 独立宿主和控制端真实 v2 RPC 拒绝门禁完成后，才可进入 M2 验收。不合 main、不推送、不发布。

### 6.1–6.3 评审 P2 修正：元数据增量与大会话追赶

`f6cb2e8` 的 state/capabilities/identity、lifecycle、automation、同步失效变化都借完整 snapshot 保证原子性，导致大会话的高频元数据事件携带整份对话，单个事件超过 2 MiB 时还会立即挤出回放缓存。此问题在正式 API/renderer/v3 接入前修正：

- 改用已有的 state、capabilities、identity、lifecycle、automation、synchronization 增量；只有权威历史整体替换和显式重同步仍发布完整 snapshot。状态路径不再复制/序列化整份对话，也不靠提高缓存限额掩盖问题。
- 三处有界缓存统一使用 AgentEventBuffer，为内部不可变 DTO 在入队/尾项合并时记录 UTF-8 字节数，筛选/淘汰只更新计数，不再反复 JSON.stringify 整段缓存。因此约 1 MiB 的完整快照即使仍保留在 owner/replica 窗口中，后续状态增量也不会再次扫描它；原有数组标点开销、项数/字节限额、合并和丢失水位语义保留。
- 事件信封可携带 `automation` / `synchronization` 伴随字段，与主 change 共用同一个 revision。能力降级、就绪/生命周期变化仍原子更新 automation；断线状态同时带上同步失效，不能只通知失效而漏掉 transport 变化。replica 应用主变化与伴随字段后才提交该修订。后续 API/IPC/v3 的白名单转发必须保留这些字段。
- 带伴随元数据的事件不能参与工具进度合并，replica 也不接受以进度覆盖跳号的方式夹带它们；原有显式 previousRevision/previousSequence、纯累计工具进度合并及只读 resync 规则保持。
- 新增约 3 MiB（300 条 × 10 KiB）会话回归：与空会话逐项比较所有元数据事件字节数，确认完全一致；连续 10 次状态变化后，落后 1 个或 10 个修订都直接返回增量并可正确追赶，不返回 overflow、不读取快照。另覆盖约 1 MiB 完整快照仍在两端缓存中时，状态路径的整份对话克隆/序列化次数均为 0，以及 UTF-8/合并/筛选/淘汰记账边界。扩展能力降级/断线的同修订一致性、禁止元数据进度合并测试；真实 Pi 断言改为检查实际 capability/state 增量及其 automation，不再只监听 snapshot。
- 当前 Linux 隔离基线中的观测：历史 3,117,571 字节，单条 state 事件最大 **369 字节**，10 次 owner + replica 更新平均 **0.079 ms/次**。只记录性能数据，不将耗时作为易波动的测试通过条件，也不宣称跨机器性能保证。

本次修正门禁：完整隔离基线 **33/33**（投影增至 **24 组**）、构建产物 + 真实 Pi/loopback **21 项**、旧 GUI/v2 smoke **13/13** 全通过。仍无新 IPC、renderer 或 v3 接入；Windows/macOS 实机、安装包及真实服务商不在本轮验收范围。
- `.pi/verification/multi-agent-baseline/2026-12-04T21-01-25-875Z/`
- `.pi/verification/pi-backend-native/2026-12-04T21-02-18-774Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T21-02-30-493Z/`

本次评审修正按用户要求 amend 进 6.1–6.3 的同一个本地 commit（替代 f6cb2e8）；不改前序提交，不合 main、不推送/发布。

## 24. 6.4–6.6：标准本地 API 与真实 v2 控制端隔离

本组在 aea2274 上继续实现，按用户要求创建一个新的本地 commit，不 amend 前序。第 6 阶段实现与本轮门禁完成，保留 M2 用户评审/验收边界；第 7 阶段未启动。

### 正式 core/preload 接线

- `src/shared/agent/api.ts` 定义独立 AgentLocalApi、请求/结果契约和固定频道表；正式 preload 仅在原 `window.spi` 下增加 `agent`，旧方法/DTO 不重载。30 个 invoke 和 1 个单向 unsubscribe 均由注册层逐项传入 `{ remote: false }`；ApiRegistry 原有默认值、v2 协议、旧只读 allowlist 不变。Caller 的 WebContents 改为显式 type import，没有引入 Electron 运行时依赖。
- invoke 分组：backends/list/open/snapshot/eventsSince/subscribe/close；submit/steer/followUp/cancel/answer/automation；Outbox edit/update/finish/cancel/resume；models/selectModel/setOption/commands/invokeCommand/contextUsage/compact/suggestName；history list/resolve/rename/delete。不提供任意命令、原生模型编码、后端加载或 launcher/config/layout/pins 写入口。
- open 的 ID 由宿主生成，返回独立 binding `{sessionId,generation,identity,cwd}`，随后再读快照，避免快照 conflict 使已打开 writer 变成调用方未知的资源。list 只列标准绑定，不将旧 GUI 的运行标签强制转换为新 DTO。公开操作使用 sessionId/generation，manager 在 await 前后复验；旧 handle 不会操作替换 owner。
- AgentBackendSession 的 `validateOwner()` 是无 RPC 的绑定身份/生命周期检查。公共操作使用单独的租约写端口，调用私有 Outbox/automation 方法前再次验证；原注册管理端口及 promise/receipt 身份不变。交互答案在当前 pending 请求上再次校验，最终消费、计时器和一次性应答仍在原 owner。取消回执只返回本次真正收到的内容，不放入快照/回放，不补图、不自动重发。
- core/optional 能力仍检查等级、操作存在性及静态代码注册的 verified scope；IPC 不能提供 scope。未知写能力拒绝；仅 models/commands/context-usage 的显式只读探测可在静态 scope 匹配且适配器方法存在时查询实际可用性，不能借“探测”启动压缩、命名或模型任务。Pi 的快照 scope 更新为 response-boundary-native-read，与当前实现一致。
- `agentApiCodec.ts` 严格校验请求键/参数数量并重建所有标准出站 DTO，保留已审查的 automation/synchronization 原子伴随字段。未列出的 provider/native/error 属性不透传；tool.input 是明确允许的工具参数 JSON 数据，不是配置/命令加载入口。新返回值是 `{ok,value}` / `{ok:false,error:{code}}`，不携带任意 Error.message；提供中英文本地错误格式化 helper，但未宣称标准 GUI 错误体验已接入。
- `agent:event` 经拥有者本地 sender 发送，注册层没有 publish/broadcast 依赖。订阅按本地窗口与 generation 隔离、幂等且最多 256 项；unsubscribe、窗口关闭、renderer 丢失及 core 关闭清理对应兴趣，不影响其他窗口。不可编码的后端帧转为同 cursor 的 code-only 只读 resync 信号，不泄漏原始对象，也不静默停止订阅。远程窗口的所有 agent invoke 在本机拒绝，单向 agent send 不代理给 v2。
- native 明确关闭通知清理标准绑定，失败/断线不隐式重开。补正 Pi dispose：已退出但仍持有 tab/outbox 的同一 runtime 可进入既有关闭/尾输出协调器；旧 handle 不能关闭替换 runtime。自然退出、恢复和尾输出原有门禁继续回归覆盖。

### 6.5 / 6.6 的证据，不是标准 GUI 验收

`test:agent-local-api` 直接加载正式 applicationCore、生产服务 chunk 与正式 preload，校验依赖清单/构建哈希；Node 独立宿主只替换 Electron 边界，通过 createServices 注入内存测试 backend，未重编译/替换 core。覆盖双 core 同 ID 隔离、目标 generation、字段白名单、模型/选项、现有 Outbox 的真实图片/编辑版本、待处理交互、一次性取消回执、原子能力降级、只读探测、回调中 owner 退役、畸形帧与订阅清理。生产图/产物不包含 fixture ID 或激活分支。

其中 v2 使用生产 RemoteHostService/RemoteClientService、真实 loopback TCP + Noise/RpcPeer 配对，明确确认连接取得 **control**，再用每个方法的契约参数枚举全部 **30 个新 invoke**，均返回 `Unavailable operation`，处理器执行计数不变。真实单向 unsubscribe 不执行、不改变本地订阅；peer 的会话兴趣集合不变；标准事件既未进入 host.broadcast，也未进入真实 peer 的 `ipc.event` 发送路径；拒绝后本地仍可读取/订阅。另测远程应用窗口不能代理新接口或收到本机标准事件，不能只靠只读端或 client 丢弃未知事件宣称隔离。

补充实际 Electron/IPC 证据：原 `runtime-env` 私有显示夹具中，通过正式 `window.spi.agent` 对真实选定 Pi 1.7.0 执行 metadata、open、subscribe、snapshot、models、context-usage、automation、close/list 检查，继续验证稀疏 PATH/手动 Node 与 Pi 配置哈希。它是从测试脚本调用正式 API，**不是**将旧 renderer/store 切换为标准 GUI，也不把 Node 边界模拟视作真实 Electron 证据。

最终验证：完整隔离基线 **34/34**，新增正式本地 API/v2 隔离 **14 组**，Pi backend/conversion **60 组**、投影 **24 组**、正式 core/环境继承与迁移/路径/权限回归全部通过；构建产物真实 Pi+loopback **21 项**、私有旧 GUI/v2 smoke **13/13**（含上述实际 API 检查）、实际 Pi 路径/列表 **17 条**（0 模型调用）。旧 Settings 源码测试显式加载新的真实通用模块，不以生产 fallback 或空 mock 绕过接线。报告：
- `.pi/verification/multi-agent-baseline/2026-12-04T22-53-39-131Z/`
- `.pi/verification/agent-local-api/2026-12-04T22-54-32-374Z/`
- `.pi/verification/pi-environment/2026-12-04T22-54-29-176Z/`
- `.pi/verification/pi-backend-native/2026-12-04T22-45-13-914Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T22-45-26-046Z/`
- `.pi/verification/pi-session-paths/2026-12-04T22-54-37-783Z/`

所有测试使用临时 HOME/Pi/XDG/AppData、合成资料和 loopback，未调用真实外部模型/Dev Tunnels。Windows/macOS 实机、安装包、标准 GUI/持久层/v3 整体切换仍未验收。没有接入无保护真实后端；其会话限制提示/人工知情确认与对应本地化体验仍必须在实际引入时同批完成，不能用此处的 code-only/helper 代替。M2 通过用户评审后才进入第 7 阶段；不合 main、不推送/发布。

### 6.6 评审 P2 修正：阻断标准会话经旧 v2 通道绕行

a63db6c 的 remote:false 只隔离了 agent:* 入口，未隔离它们创建的 Pi runtime。原独立宿主将 legacy.listSessions 写成空数组，确实遮蔽了 sessions:live → session:get-state 订阅 → pi:event / 旧写入口的绕行。先改为返回实际标准会话并用真实控制端配对复现；失败证据 `.pi/verification/agent-legacy-isolation-review/before.log`（`local-only standard sessions must not be enumerable through legacy v2`）。**此前 14 组入口拒绝不能被当作会话级隔离证明。**

本轮选择修复会话隔离，不接受继续共享远控：
- AgentManager 在调用后端创建代码前标记标准 runtime 为本地限定，覆盖启动中、已退出但仍保留 tab/outbox、恢复及不确定失败清理。标记不随投影丢弃而解除，只在可信 native-close 或适配器确认 writer 不存在时释放；不能把已有 Legacy writer 就地重新声明为私有。Pi 的 ownsSession 是纯内存 owner 观察，无 RPC/发现/新进程。
- RemoteHost 在加入自动会话兴趣前检查 ID/复合目标及 host-owned 预授权，await 返回时再检查；Std ID 的旧 session/messages/YOLO/terminal 读写/单向调用均拒绝为 Unavailable operation，不进入业务 handler、不建立订阅。旧 Legacy 会话仍正常枚举、订阅、提示与终端操作。
- sessions:live、yolo:get/yolo:changed 对远程过滤本地 owner；旧历史扫描、pins 及 sessions:changed 按所属 Pi 的当前规范文件键/owner 映射过滤。session:open 的保存路径及 rename/delete/pin 的路径入口检查当前 owner，覆盖相对路径、目录别名、file URL 和叶链接；文件变更在已有共享租约内再次检查。没有把 cwd/文本当身份，也没有放宽历史文件授权。
- pi:event、session:closed、terminal:event 在进入远程 outbox 前检查可见性；累计工具输出真正写入时再检查，关闭/撤销兴趣同时清除待发工具项。最终关闭通知经过过滤/清理后才释放 runtime 标记。本地旧兼容 DTO 和调用仍完整保留，agent:event 也在 host 端明确保持 M2 零发送。
- 活跃 UI 事实按 sessionId 读取。本地标准 owner 不把 v2 设备当作可应答 UI，不能借一条仍在线的旧远程连接继续自动代答或工具执行；Legacy owner 仍保留远程 UI 行为。实际请求的保护、Stop、generation、健康及一次性仲裁未被替换。

证据升级：独立宿主 **15 组**使用真实 Noise/v2 控制端，Legacy 夹具不再隐藏标准会话；枚举全部旧会话路由/终端 send、路径别名，并检查 handler/兴趣无变化、原始 peer 发送无标准数据、本地兼容仍可用。强行预置陈旧兴趣也无法收流；关闭通知和重开时的启动/Yolo 推送不泄漏。投影 **26 组**覆盖创建前标记、失败清理、禁止 Legacy owner 私有化及投影释放不降级；远程 **22 组**覆盖延迟发送复验/关闭清理。

实际双 Electron + 真实 Pi + loopback 的 remote smoke 中，已取得 control 的远程窗口不能列出标准 ID、读取其状态/消息、发送 prompt、abort、close、recover 或按文件重开，也收不到该 owner 的原生流和 YOLO 标记；同一个标准任务仍可从本地执行并读取完成结果，原 Legacy 远程提示/终端/重连/角色流程继续通过。完整隔离基线 **34/34**、正式 native **21 项**、GUI/v2 **13/13**、实际路径 **17 条**通过：
- `.pi/verification/multi-agent-baseline/2026-12-05T00-08-37-377Z/`
- `.pi/verification/agent-local-api/2026-12-05T00-09-29-124Z/`
- `.pi/verification/pi-environment/2026-12-05T00-09-26-113Z/`
- `.pi/verification/pi-backend-native/2026-12-04T23-58-22-935Z/`
- `.pi/verification/pi-backend-smoke/2026-12-04T23-58-34-679Z/`
- `.pi/verification/pi-session-paths/2026-12-05T00-09-34-827Z/`

**隔离边界**：这是当前 GUI/native runtime 所有权及兼容通道的内存策略，不是转录文件的永久 ACL、加密或 OS 文件沙箱。释放 native owner 后，原生 Pi 历史仍遵循既有授权目录/格式，旧版或新的 Legacy runtime 可按原规则打开；也不声称阻止其他已授权本机程序/工具直接读取同一磁盘资料。没有引入新持久权限、renderer/v3 切换或真实外部服务。本次修正按用户要求 amend 进 6.4–6.6 的同一个本地 commit（替代 a63db6c）；不改前序提交，M2 不追认验收，不合 main、不推送/发布。

## 25. M2-001：原生上下文替换的文件归属与单 writer 修复

f23e779 的 M2 技术验收虽通过当时全部门禁，仍由独立真实 Pi/controlling-v2 探针判为 **BLOCKED**：合法扩展命令调用 newSession 后，旧 runtime ID 仍不可远控，但新活动文件未进入缓存 owner map，旧 scan 暴露 title/name，旧 open 可创建第二 runtime 并读取新内容。显式 snapshot 才更新缓存，不能用作授权前提。相同 cache-miss/spawn 基础逻辑在 main 已存在，不能把全部 duplicate-writer 行为归为 M2 新增；M2 特有失败是活动 local-only owner 经旧通道暴露。main 的纯本地路径未在本轮独立 E2E 复现或修改。

本轮在 refactor/multi-agent-backends、f23e779 基础完成修复，按用户要求 amend 进 6.4–6.6 原提交（替代 f23e779，误建的 139c5cb 不保留为独立提交），**等待用户重验收**：

- Pi-only `fileOwnership.ts` 为同一 `sessionFiles` map 维护 runtime/generation、上下文版本、执行版本和待切换目标。没有第二套执行队列或 writer。所有原生 prompt/steer/follow-up、Outbox、命名和压缩交付在写入前立围栏；ACK、settled、可信 current 与未知 session 生命周期事件合并触发只读 get_state。旧版本/旧 owner 的结果不能解除新围栏；失败保留不确定性，不重放任务。
- 私有桥在 session_before_switch / session_before_fork 往返主进程确认，位于 SDK teardown/建新文件之前；session_start 报告可信 current。保存文件 open 在缓存命中和 miss 时均先预留、等待其他 runtime 初始化并校准所有 owner，再复用或创建。切换目标与其他 writer、历史 mutation 租约、保存文件预留冲突时拒绝。启动失败未确认退出/尾流排空前保留跟踪；恢复使用稳定文件凭据，不要求已证明稳定的无响应进程先回复 RPC，未知上下文仍拒绝恢复到旧缓存路径。
- 真实替换才清理 Pi 转换缓存，主进程在 response-frame boundary 捕获 identity/reference、cwd、能力、状态、历史/当前输出和交互，向标准投影原子发布 context 后释放归属围栏。GUI Outbox 的 paused/editing/图片保留，关闭继承 YOLO、取消旧交互，不自动 Resume。普通元数据继续小增量；完整快照只用于实际上下文替换/权威重读。同 history epoch 快照单飞，跨 epoch 和已捕获但未发布的结果不能冒充新 baseline。
- Legacy 与标准目录操作共用归属权威和文件预留。远程 scan、scan-recent、pins、pin/open/rename/delete 及规范路径别名在 local-only owner 执行/归属不确定时隐藏或拒绝未证明归属的文件，不能用文件存在、时间戳或缓存 miss 证明 closed。已知稳定的其它 Legacy owner 仍可访问；围栏结束后闭合历史保持原规则。无法证明完成/取消的 SDK 边界保持围栏，需显式关闭，不超时假定成功或重放。

永久回归包括 10 项 owner 状态机、原子 context/旧快照隔离、同 epoch snapshot 单飞、不同文件与初始化并发、失败 bootstrap 恢复、未知原生 session 事件主动校准。实际正式 core/services + Pi 1.7.0 + 真实 Noise/v2 的 **18 项**覆盖 standard/legacy × new/switch/fork × 命令仍执行/handled 后，以及冲突 writer 拒绝与普通扩展取消；同时检查本地 direct open、远程 title/name/pins/路径和 file-URL、mutation、Outbox 附件/编辑、Legacy 正向和 closed-history 正向。此矩阵仅模拟 Electron 边界，**不是实际 GUI 测试**。

最终代码复验：隔离基线 **35/35**（Pi backend 61、投影 27、正式 API/v2 15、remote 22、core/环境 24）、agent-tests 类型检查、正式 native **21**、上述实际归属矩阵 **18**（0 model calls）、实际私有显示 GUI/v2 **13/13**（逐套 results.json 完成标记）、实际路径/列表 **17**（0 model calls）、当前安装 Pi 1.7.0 modular/selected-CLI 图 steer/自动压缩方法探针通过。后者含合成 run/controller/input hook，不冒充完整 CLI overflow E2E。

原失败探针只复制到新目录：handled 瞬间仍观察到旧缓存，但新文件未被远程发现/重开/读取，runtime 数为 **1**，且已有标准失效通知；围栏保护这一窗口。永久矩阵另证自动校准和 context 发布结束，不靠客户端 snapshot。原探针 exit 0 本身不是通过条件，复验另外断言无泄漏/无第二 writer。

最终证据索引：`.pi/verification/m2-repair/2026-12-05T06-23-53-729Z/acceptance.md` 与 `audit.json`。原 BLOCKED 目录 `.pi/verification/m2-acceptance/2026-12-05T03-01-50Z/` 保持原样；源码/构建/Pi 图哈希、依赖清单、GUI 完成标记已核对。全部使用隔离 HOME/Pi/XDG/AppData、合成记录、loopback 和私有显示，无真实外部模型或 Dev Tunnels。Windows/macOS 实机、安装包、真实 provider 质量和新 GUI/持久层/v3 仍未验收；这不是永久历史 ACL、OS 沙箱或跨进程文件锁。技术复验通过不代表用户验收 M2，第 7 阶段仍未启动；本次仅按用户授权 amend 修复，main 不变，不合并、推送或发布。

## 26. M2 取消围栏 P2：Pi 端终结信号（待用户重验收）

用户在 8d781e8 上确认 M2-001 已修复，但拒绝验收：Pi 依次执行 before handlers，CLI 注入的 sPi 桥默认早于设置/目录扩展；桥放行后，后续扩展取消会直接返回，不发 session_start。旧 switching 也禁止只读校准，形成活进程/全部历史操作永久冻结。原取消测试将守卫放在桥前，不能作为此场景证明。这个新 P2 成立，不追认上一轮 M2 通过。

按用户选择的路线 1 实现，并按本次授权创建独立本地 commit（不 amend），**M2 仍待用户重验收**：

- 新的 `piContextProtocol.ts` 是随 sPi 构建的 **Pi 子进程私有兼容适配器，不是官方 Pi 协议升级**。由固定的 Node --import 加载，使用 Node >=22.19 的同步 module load hook，在唯一识别的实际 AgentSessionRuntime 模块末尾追加原型观察包装；原方法体、参数、返回对象和异常保持，newSession/switchSession/fork/importFromJsonl 原调用在 finally 产生带 token、operationId、当前文件/native ID 的 completed/cancelled/failed 终结帧。没有修改安装的 JS 或真实配置，也没有另起 Pi writer。该实现依赖已识别的 SDK 结构，当前完成 1.7.0、1.8.0 实测；未来升级仍需复验，不是任意 Pi 版本保证。未识别/有歧义时，before 阶段明确取消并提示，不假装具有完成证明。
- 只绑定 RPC 桥的实际 SessionManager/host runtime，同进程 SDK 子 agent 不冒充 owner。AsyncLocalStorage 保留嵌套与后台因果 ID；宿主按 runtime/generation 和有界操作集合配对。ACK、agent_settled、计时器、isStreaming=false、读到旧 file/ID 都不能结束仍未终结的操作。配对 terminal 只允许随后只读 get_state；文件和原生 ID 必须与 terminal 一致，再完成权威 context 发布后解除围栏。重复、迟到、旧代、无配对或重叠操作不能误释放新围栏，没有 prompt/切换/交互重放。
- 支持没有宿主命令回执的后台切换，不改成一律拒绝。后续守卫仍等待时保留 fail-closed，真实取消/失败/成功返回时自然终结。私有控制帧在 PiManager 消费，不进入旧 GUI/标准通知或远程流；Node stdout 接管后仍走原 Writable 队列。私有 preload 到达实际 Pi 后移除，桥在未适配形状下也清理它，工具不继承；不接收外部 NODE_OPTIONS 或 renderer 模块路径。
- 健康读到正常 get_state 但归属仍 pending/已换版本时，只确认传输存活，不应用旧 context、不解围栏、不唤醒队列，不再误报 unresponsive。切换期间 lifecycle 围栏已阻止工具，删除切换额外制造的永久 Stop-style hold；已有 Stop/UI-loss hold 保留，暂停队列/图片/编辑项不自动恢复。

永久测试已纠正默认顺序：CLI 的桥在设置扩展取消守卫之前。实际正式 core/services + Pi + Noise 控制端的 **36 项**覆盖 standard/legacy × new/switch/fork，包含原 M2-001 执行中/handled 窗口、桥后取消、实际 runtime teardown 的测试专用异常注入、ACK 先返回的延迟后台取消/成功、旧状态及健康读取不得提前解围栏、同文件重切、本地重开/提交/快照/健康、其它 Legacy writer 和队列保护。矩阵仍仅模拟 Electron 边界；实际 GUI 是另一套独立证据。另有 8 项生产器契约、13 项 owner 状态机、35 项 health/recovery 等，验证嵌套/并发/迟到/错误结果配对、原始参数/结果/异常、stdout 接管、子 agent 隔离和工具环境清理。

**版本选择及身份补充**：本轮发现 managed launcher 已选 1.8.0，不是前次验收的 1.7.0。早期未记录版本的 launcher 运行不能声称是 1.7；最终使用真实发布链接固定 1.7，同时验证当前 1.8，未改 current-version。1.8 首次目录可能延迟创建，旧“直接父目录一定存在”假设会让链接根的候选路径失去规范身份；现共用 canonicalPiFileCandidate，只解析最近存在的祖先并拼回缺失部分。它不是存在性/授权证明，读取/变更仍检查真实头部、目录与链接，Windows cwd 不被 realpath，格式不迁移；新增多层缺失目录/别名与缺失文件拒绝回归。

最终同一源码：隔离基线 **36/36**、agent-tests TS 通过；**1.7 和 1.8 各自** native **21**、归属/取消矩阵 **36**（0 model calls）、实际私有 GUI/v2 **13/13**（合计 26 套/260 检查完成标记）、路径 **17**（0 model calls）、安装版 modular/实际 CLI 图 steer/compaction 方法探针通过（不是完整 CLI overflow E2E）。原 M2-001 副本两版均无远程发现/重开/私有 marker，runtime 数 1；取消副本两版立即/3s/18s 本地重开同一 owner，snapshot/submit 可用且 healthy。

取消原脚本的 hello 在修复后能真的提交，受控 loopback 返回失败导致 4 次请求，因而触发其旧零调用断言；保留该失败记录，不改原件。最终副本只将 hello 改为已有无模型扩展命令，以同时验证 submit 准入和零模型调用；固定 1.7 的副本另仅替换 launcher 为实际发布 JS 入口。不是用 exit 0 代替结果断言，也不把本轮旧缓存仍可短暂存在说成已同步完成。

最终报告：`.pi/verification/m2-native-completion/2026-12-05T18-40-11-575Z/acceptance.md`、`audit.json`。两版安装文件与版本选择、用户 /tmp 复现和原 BLOCKED 证据、AGENTS.md、HEAD/index/main 均核对未变；源码/构建与逐套完成标记已关联。全部使用隔离 HOME/Pi/XDG/AppData、合成记录、loopback、私有显示，无真实外部模型/Dev Tunnels。Windows/macOS 实机、安装包、真实 provider、新 GUI/持久层/v3 仍未验收；仍非永久磁盘 ACL、OS 沙箱或跨进程锁。M2 等待用户重验收，第 7 阶段不启动；本次授权仅创建本地 commit，不 amend、不合 main、不推送或发布。

## 27. 27274e9 评审补修：活跃围栏、preload 与打包资源

用户对 27274e9 的 #1–#5 评审成立，本轮一并修正，并按用户授权 amend 进 27274e9（不改更早历史），**M2 仍待用户重验收**：

- **活跃围栏闭环**：`isFenced = switching || transitions.size > 0` 统一用于 observe、published、confirmDead、request/syncFileOwner、refreshFileOwners 和恢复；恢复在 freeze/终止旧进程之前即拒绝活跃操作。before 先校验 canEnterNative，目标 claim 按 operationId 保存；并发未准入不改外层状态，嵌套拒绝只处理自己的 claim，ready 在活跃期仅记录 reset/cwd/fresh，不清 switching/target，不启动校准。最后匹配 terminal 后才可读、核对 file/native ID、发布 context；不会在桥已 ready 而设置扩展 session_start 仍等待时提前发布 released。
- **逻辑路径 preload 清理**：PiRuntime 对私有模块先做 native canonical 文件解析，按固定路径生成 URL；用一次性 SPI_CONTEXT_PROTOCOL_PRELOAD 保存本次精确注入项，detach 只移除该完整 token 并删除标记，保留其它 NODE_OPTIONS，不依赖 import.meta.url 与逻辑路径文字相同。启动探测仍清除外部注入；新增有符号链接、空格/特殊字符的实际 Node 子进程回归和 packaged 命名/canonical URL 回归。补安全可选链与无关模块的快速退出。
- **完整打包链**：extraResources 新增 `out/main/piContextProtocol.js → spi-pi-context-protocol.mjs`，与 `spi-permission-extension.mjs` 同目录。固定资源解析区分开发 JS/打包 MJS，Core 使用注入的 resourcesDirectory，detect/start 明确拒绝缺失资源，distribution archive 校验两者，不改发行描述符 schema。不是在生产中忽略资源缺失；旧测试替身显式提供占位资源。
- **显式只读恢复**：checkSession/getState/readAtBoundary 在 changed 或 needsRefresh 时申请共用只读同步，解决取消后 file/ID 不变且初次自动同步/标准 context 发布失败的残留 boundary。同步内部读不能造成失败自旋；只有更新的版本/工作可追加自动读取，任务/交互/切换不重放。故障注入覆盖三种显式入口与原生状态/历史、标准发布失败。
- **检查完整性**：生产入口图纳入 piContextProtocol.ts；新增资源缺失 detect/start、发行资源校验和真实 packaged smoke。本地计划已同步此前路线 1 提交 27274e9、本轮待评审状态。

真实矩阵由 36 扩为 **54 项/版本**：standard/legacy × new/switch/fork，新增桥后设置 session_start 阻塞、并发拒绝、withSession 内嵌套冲突；活跃期直接 state、snapshot、recover 都不得跨围栏，健康读不解锁，外层 target/claim 保留，最终 terminal 后恢复。固定 Pi 1.7.0 与当前 1.8.0 各 **54**（0 model calls）、native **21**、实际 GUI/v2 **13/13**、路径 **17** 与安装版方法探针通过；基线 **36/36**，含 owner 15、producer 9、runtime 16、health 37、backend 63 等，agent-tests TS 与隐私检查通过。原 M2-001 和取消探针副本继续通过，原件未动。

另用本地 Electron、离线设置在独立目录生成真实 Linux x64 dir 包（非发布），两版 Pi 分别运行 packaged 进程：native PTY、实际 GUI、打包态 relay 关闭/忽略测试覆盖、正式 Core/preload 从外部两个 MJS 启动 Pi 并自动发布原生上下文快照、second-instance cwd 复用均通过。两个 standalone 入口由 builder 外置，不要求重复留在 ASAR；外部字节与构建入口一致，其余主图字节与 ASAR 一致。此证据只补当前 Linux dir 资源/启动链，不代表完整阶段 8、跨平台包、签名或发布验收。

最终索引：`.pi/verification/m2-review-27274e9/2026-12-05T19-29-33-527Z/acceptance.md`、`final-audit.json`。全部功能门禁 exit 0；最初汇总脚本误要求 standalone 也在 ASAR，原 `audit.json` 及错误保留，修正布局关联后的只读核验另存 final-audit，不把校验器错误伪装成功。源码/产物、26 套 GUI 完成标记、两次 packaged 完成、两版安装/版本选择、原用户证据、HEAD/index/main/AGENTS.md 均核对；未改真实 Pi 安装或配置。M2 继续待用户重验收，第 7 阶段未启动；本轮仅按用户授权 amend，不合 main、不推送或发布。

## 28. M2 用户验收通过与收尾

用户已明确确认：**“M2验收通过，可以结束M2了。”** M2（第 4–6 阶段）至此关闭，最终验收基线为 `fd90ee876f3da124ae9ba49466ccf660732e66a7`，位于 `refactor/multi-agent-backends`。§25–§27 的失败、补修和技术复验记录保持原时间语义，不将当时的 BLOCKED 或待评审状态追改为已验收；最终证据仍以 §27 的报告/哈希关联为准。

两条非阻断微注保留现状：denied 后直到 endNative 的短暂 target 保留受活跃围栏保护；commit message 不再为补充描述而改写，完整补修范围见 §27。无需因此继续修改代码。

验收范围仍是 M2：Pi 兼容能力、标准投影/本地 API、旧 GUI/v2 隔离、数据/目录与 native owner 协调，以及已列明的 Linux dir 资源/启动验证。不扩大为标准 GUI/新持久层/v3、完整阶段 8、跨平台实机或外部服务验收。**第 7 阶段尚未启动，后续推进等待新指令。** main 保持 `7adc29f`，收尾文档按用户后续单独授权提交；不隐含第 7 阶段实现、合并 main、推送或发布授权。

M3 的独立跟踪计划见 [M3 实施计划](history/m3-implementation-plan.md)。提交计划不代表批准实施；正式入口仍保持 M2 状态。

## 29. M3 获批实施：A 包第 1 步映射与失败基线

在计划提交 `21389cf` 之后，用户明确批准并要求开始实施。当前交付仅为 [A1 功能/权限/测试映射与反例](history/m3-feature-test-mapping.md)：可校验的 27 组功能映射、11 个真实模块/Noise loopback 探针、11 组后续门禁、隔离基线关联及源码/日志哈希。`test:m3-mapping` 校验落点与报告边界，`test:m3-baseline` 复用适用的 M2 基线并单列迁移缺口；执行结果以每次新建的 `.pi/verification/m3-step1/` 报告为准，不预设通过。

本步不修改生产源码或正式 GUI/v2 接线，不启动已安装 Pi/模型/GUI/Dev Tunnels，不迁移真实配置。报告的 `step1Passed` 不等于 `m3Ready`；后续标准 bootstrap/store、typed 管理/租约、v3/终端及实际 GUI/Pi/打包门禁均不能从旧模块观察自动推导通过。M2 证据与验收保持不变；未提交、合并或发布本轮实现。

## 30. M3 A 包完整准备：契约、bootstrap、标准视图与终端

用户随后要求完成 A 包并合成一个实现 commit。本轮第 1–4 步交付、模块边界与验证层次见 [A 包准备交付](history/m3-a-preparation.md)。正式 renderer 仍是旧 App/v2；prepared workspace 组合真实标准 API、新状态桥、catalog/pins 协调与终端服务，新视图使用 shared replica 和 leased main bootstrap。新服务不由旧 Core 自动激活，不迁移真实配置，不发布半套 v3。

Core 的独立 Pi 注册、动态 launcher/availability、去重退出计数及本地标准契约已接入；管理态与 backend commit 分开，提交前恢复拒绝不封死活 owner，提交后 host 拥有替换/清理。调用 lease 不污染共享只读 flight、后台队列或已接受 Stop/compaction 的后续维护；原生管理失败仍可 retry/close，所有新通道保持 remote:false。现有 native 权威/claims/完成证明不重写。

A 包联合执行由 `test:agent-a` 在新 `.pi/verification/m3-a/` 报告目录记录，严格区分 `aPrepared` 与 `m3Ready`；实际 fixture GUI 直接构建正式 preload 源码，另有 Pi 1.7/当前选择的零模型矩阵/public 管理验证。A 包技术通过不等于用户 M3 验收，不包含 B/C、阶段 8、主分支合并、推送或发布。原 §28–§29 仍保留各自时点语义。

## 31. cca56e4 A 包评审修订（按授权 amend，非 M3 整体验收）

用户提出的 4P1/4P2 修复与 successor tests 见 [A 包评审修复](history/m3-a-review.md)：命令 label/opaque ID 分离、AgentApp remote 状态归 store、Pi rename 权威 delta/标准 catalog 通知、写后失权分类，以及 pin 无伪 owner、canonical locator、可用性三态本地化、单调 launcher revision。原 cca56e4 与 M2 证据不追改；本轮新报告单列，门禁完成后按用户明确授权 amend 原 A 包实现提交，不改写计划提交，不启动 B/C 或切正式入口。

## 32. 253fd43 P3：重复 Pi 发现的性能修订（按授权 amend）

后续评审指出每标签 spawn 重做 which/登录 shell 的正式旧 GUI 退化。本轮新增 Core 实例内、按 revision/手动 Pi/Node 路径键控的正结果与 single-flight 缓存；路径仍存在时复用，设置成功保存或入口移除后重新发现，旧异步结果不能污染新选择。显式 `pi:find` 保留新发现语义，不缓存失败/null，不复用完整 invocation 或绕过 spawn 前 validate。测试只用临时文件和可控 finder，不执行用户登录配置；详见 [评审修订的 P3 记录](history/m3-a-review.md)。本轮独立门禁完成后按用户明确授权 amend 原 A 包提交；不启动 B/C，不修改真实配置/安装，不合 main、推送或发布。

## 33. A 包评审通过与 B 包准备（按授权独立提交）

用户已评审通过 `a4aa901` 并要求下一步。本轮推进已批准计划第 5–6 步，详见 [B 包 v3 授权与事件链准备](history/m3-b-preparation.md)：复用 Noise/配对/同一 workspace、manager 和终端 authority 的 prepared v3，连接/角色/known-scope/兴趣隔离、最终 native/RPC/AEAD 写租约、同设备单 attachment 终端、替换前 flush 与旧代屏障、有界单槽进度及无写重放 client。

`test:agent-b` 关联 A13/base36 与新增实际 Noise/TCP 正反门禁，真实 Pi 双版本零模型矩阵另记录。生产 Core 默认仍 v2/旧 App；C 的 GUI/IPC/新持久层/v3 一体化激活、真实双 v3 GUI/Pi/分发与 M3 联合验收未开始。B 代码完成/技术门禁不等于用户 M3 接受；独立联合门禁完成后按用户明确授权独立提交 B，不 amend A、不启动 C、不推送、合 main 或发布，真实配置/安装及原证据保持不变。

## 34. B 评审通过、C 源码切换开始及停电中断

B 已提交 `4cd0334`，随后用户明确评审通过并要求下一步。C 的 Core/workspace/new-state/v3 与正式 AgentApp 接线、旧 layout/pin 写入口退休和部分旧门禁演进已在工作树进行，但完整联合验证尚未完成。用户告知服务器停电，已按要求停止实现和测试，仅保存现场。

当时现场：out 落后于最新源码，native ownership 矩阵的 v3 编辑整体未应用；首轮 baseline31/36，后续五项定向门禁及 client12/remote22/store19/类型检查有通过记录，但不能升级为当前源码的整体通过；直接运行 probes 模块的0退出无完成标记，不算执行。完整现场见 [C 停电交接](history/m3-c-handoff.md) 与 `.pi/verification/m3-c-interrupted/` 快照。

## 35. C 恢复中断点、提交 `524d785` 及评审修复

恢复后按交接顺序完成：先 `npm run build` 消除过期 out，完整 baseline **36/36**，`--probes-only` 真正执行 11 个 probe（6 satisfied / 5 gap-reproduced）；`scripts/pi-context-ownership.test.cjs` 升级为正式 v3 successor（`createAgentRemoteClient` 固定 v3、标准状态桥初始化、标准 reference open/pins/history-list 正例、旧 RPC 显式 `invalid-request`），保留全部 56 项原生围栏与 modelCalls=0，Pi **1.7.0 与 1.8.0 各 56/0**。过程中发现并修复真实缺口：标准 `agent:history-list` 丢掉了 v2 `sessions:scan` 的 host 可见性门控，`PiAgentBackend.historyVisible` 按文件复验 ownership。三处 A 期“生产尚未接线”断言按 C 切换反向演进（保留原保护）。提交为 **`524d785`**（24 文件），`AGENTS.md` 保持未跟踪，无推送/合 main/发布。

随后用户评审给出 Request Changes，3 个 P1 + 3 个 P2 已修：

- **P1-1 辅助通道信封缺口**：`app:home`/`fs:list-dirs`/`fs:list-files` 返回原始值而非 `AgentApiResult`，但 host/client/remote-window 三层都把失败吞成 resolved `{ok:false}`，使远程窗口把 `{ok:false}` 当空目录/空文件用。现在已解码的辅助读取以错误帧传播（只带 code，不带原生错误正文），未识别通道仍保持受控失败。新增远程不存在路径/断线负例，`test:agent-v3` 22→**23**。
- **P1-2 设置页缺口**：补齐主机端凭据存储检查、生成/取消配对码、已配对**设备**列表与撤销、配对后真正 `connectHost`（原“配对并打开”只配对不连接）、更新**安装/重启**入口，并本地化 `layout-cleanup-skipped` 提示（原为直接输出内部 code）。
- **P1-3 三处清理缺口**：远程 `catalog deleted` 现在合并 `event.reference` 与 `affectedReferences`，并把 `removeReferences` 的 `pending` 回执转成 `agent-state:changed` 让窗口重读（原被丢弃）；远程窗口补 `render-process-gone` 释放本地 bootstrap scope（原只有 `closed`）；`agentStore` 删除匹配 tab 时同时 `terminalController.invalidate` 与 `api.unsubscribe`（原直接 `removeTabInternal`）。
- **P2-1** `catalog.resolve` 与 `catalog.list` 的门控差异经核实是**语义不同**而非不一致：列举回答“存在哪些条目”，canonicalize 回答“这个别名指向哪个文件”，后者调用方（aliases/mutate/open-or-attach/historyResolve）各自经原生文件权威复验。给它加 `historyVisible` 会让过渡期的活历史文件对 pins/open 也隐藏，故保持不加并写明理由。
- **P2-2** `RemoteClientService` 新增 `isPrepared`，把“只有显式注入 protocol 才说 v3”变成可断言事实；`agent-client-state` 同时构造裸 client 与 `createAgentRemoteClient` 并断言两者标志相反。
- **P2-3** 本节与 `m3-implementation-plan.md` 状态同步。

一个反复踩到的操作性教训：`pi-context-ownership.test.cjs` 的 npm script 会先 `electron-vite build`，而直接 `node scripts/...` 会跳过它，导致多次把**过期 out 的失败**误读成源码问题。任何依赖 out 的套件都必须先重建。

### 35.1 评审后的不阻塞打磨

在 `d4cc81a` 之上又做了 4 项不阻塞 Step 8 的打磨（其后已提交为 `10555fa`）：

- **双侧出站校验**：`agentHostProtocol` 恢复对所有回复（含辅助通道）调用 `decodeAgentReply`。它本就支持 `!call.method && !call.terminal` 并在成功时返回原始值，所以辅助读取不再绕过 host 侧白名单。`codeOnly` 同时去掉冗余的 `!auxiliary &&`。
- **辅助通道枚举而非反推**：`agentClientProtocol` 新增 `AUXILIARY_HOST_CHANNELS = {app:home, fs:list-dirs, fs:list-files}`。最初用 `!AGENT_REMOTE_CHANNELS.has(channel)` 反推，把未识别的 `pi:set-path` 误判为辅助通道而 throw，破坏了它应有的受控 `invalid-request`。
- **设置页交互**：挂载时回显已生成未过期的配对码；`status.host.state !== 'online'` 时禁用生成按钮并展示 `status.host.error`；`phase === 'ready'` 时隐藏“安装更新”避免与“重启”同时出现；`pairHost` 与 `connectHost` 分开报错（已配对但连不上不再误报“无法配对”）。
- **瞬态 write-failed 的 UI 提示**：远程 `catalog deleted` 在本地 `removeReferences` 返回 `pending` 时，把转发给渲染器的副本降为 `cleanup: 'pending'`，使窗口不会声称自己未完成的清理已完成。

**当时保留的 Step 8 待办现已收口**：`agent-v3.test.cjs`、`agent-a.cjs`、`agent-b.cjs` 的日志/summary/断言统一为 `productionCutover:true`；这只说明正式生产接线已切换，`m3Ready:false` 不变。

### 35.2 Step 8 当前技术回归结果（2026-12-08 UTC）

- B → A **13/13**（含完整隔离 baseline **36/36**、TS/privacy/build/production graph）与 v3 **23** 全通过；正式双 v3 fixture gate **7/7**。
- 真实 Pi **1.7.0 / launcher 选中 1.8.0** 各 native **21**、ownership **56**（modelCalls=0）、完整本地/多 Electron **13/13 Agent GUI/v3 smoke**、路径 **17** 和方法探针通过。旧 remote controlling-v2 正例演进为正式标准 v3 正例与 native/v2/陈旧代际/旧布局写旁路负例，不恢复兼容后门。
- 当前 Linux dir 重建后分发 **9/9** 通过，覆盖外置 MJS、ASAR、真实 packaged Core/native PTY；不是发布或跨平台验收。
- 真实 GUI 复验修复了 contextUsage state→查询→state 自触发回路、首次 durable reference 未通知、ready renderer 重挂丢布局、占位标签抢焦点、tab 右键/恢复确认、scoped partial compaction 与健康恢复/退出呈现；恢复本机更新与配对 TTL 等既有功能。新增定向回归 store **23**、projection **28**、Pi backend/conversion **64**，GUI **9**。
- [Step 8 验证记录](history/m3-step8-verification.md) 记录具体命令、successor 覆盖、报告与产物关联；本机汇总 `.pi/verification/m3-step8/2026-12-08-final/`。所有实际模型请求仅本地确定性 loopback，无真实 provider/Dev Tunnels/用户配置。
- Step 8 收口时 M3 尚待用户验收；第 9 步前两项的文档、接口/事件 schema→准入→最终写/发送边界及正反测试/当前产物证据审计已完成并按用户明确授权独立提交，见 [当前接口审计](history/m3-interface-audit.md)。生产与测试代码仍是 `a1c6fde`，本轮只改文档并补测；没有把 fixture/旧版或其它平台结果充作当前证明。独立文档提交不构成用户验收材料交付或接受，最终提交以 `git log -- docs/history/m3-interface-audit.md` 为准；后续第 9 步的接受决定见 [M3 用户验收记录](history/m3-user-acceptance.md)；未合 main、未推送/发布，未进入原阶段 8。
