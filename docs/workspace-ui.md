# Sidebar and editable outbox / 侧栏与待执行消息

> 0.4.0 起使用正式 AgentApp/store/new-state/v3；下方版本验收属于历史。[当前接口与证据审计](history/m3-interface-audit.md)。

The core editable outbox first shipped in Linux desktop v0.1.2. Minimization is public in [GitHub desktop 0.3.3](releases/0.3.3.md); matching npm 0.3.3 is public and latest, with public pinned/latest Pi installation checks and the pinned npm-installed pending-panel GUI suite verified. Immutable 0.3.2 packages are unchanged.

## Session backend and title bar / 会话后端与顶部栏

The backend picker beside the title-bar model picker shows the active session's backend. A freshly created, unused session can switch backend before its first send: sPi creates a new empty session in the same directory, rechecks both sessions, closes the old empty session, then transfers the unsent draft and attachments. Backend-specific model/settings, YOLO state and execution consent are not transferred. Sending and editing are temporarily disabled during replacement. Used sessions, history/restored sessions and read-only/disconnected views cannot switch backend; finishing a run does not unlock it. Temporary synchronization, transport or readiness failures only disable switching until recovery; they do not permanently lock an unused session. A failed post-open check reports why the switch was cancelled. The title-bar picker uses the target backend's **first registered profile**, independently of the sidebar selection. To choose another profile, use the sidebar backend/profile picker when creating a new session. YOLO is immediately to the right of context/token percentage.

顶部模型下拉框旁的后端选项显示当前会话的 backend。全新、尚未使用的会话可在首次发送前切换：在同一目录创建新的空会话，复核两边状态，成功关闭原空会话后迁移草稿与附件；不迁移模型／配置、YOLO 或执行授权。切换期间暂时禁用编辑与发送。已使用、历史／恢复会话，以及只读／断线窗口均不能切换；运行结束也不会解锁。临时同步、传输或 ready 状态异常只暂时禁用切换，恢复后未使用会话仍可切换；打开后的复核失败会显示取消原因。顶部切换固定使用目标后端的**第一个注册配置**，不沿用侧栏的配置选择；需要其他配置时，请从侧栏选择后端／配置并新建会话。YOLO 位于上下文／token 百分比右侧。

## Sidebar

Directory mode has a draggable horizontal separator between directory and session panes. Content never changes its ratio; each pane scrolls independently. Drag with the mouse, use Arrow Up/Down (Shift for larger steps), double-click or press Home to restore half/half. Small fixed minimums protect the session header when resizing the window. From 0.4.0 the ratio is debounced into `spi-agent-state.json` only after initialization/restoration is ready; legacy layout fields are not rewritten. Recent view uses the remaining sidebar height below the view/backend/profile controls.

The active session is highlighted in both directory and recent lists, including pinned rows and newly opened sessions not yet written to disk. Current standard rows use a host/backend/profile-scoped opaque reference or live binding key, never cwd or a renderer-parsed native ID: independent sessions in the same directory remain separate. Clicking an existing live row activates it without resetting draft, output, YOLO, terminal or outbox.

App-owned path labels/tooltips abbreviate the exact home prefix: `/home/demo/source/app` → `~/source/app`. Prefix boundaries and Windows drive/case/separators are handled; `/home/demo2` is not inside `/home/demo`. Real paths in IPC, layout, launch, cwd, tools, user messages, code and queued payloads are not rewritten.

## User-question navigation / 用户提问跳转（0.3.0 已发布）

消息区右下角、滚动条内侧新增两个浮动箭头：上方按钮定位到视野上方最近一条用户提问，下方按钮定位到视野下方最近一条用户提问。仅在对应方向存在目标时显示；上下两个位置固定，不会因为另一个按钮隐藏而交换位置。跳转只滚动消息内容，不移动外层页面或输入框，也不触发任何模型请求。

流式输出、窗口缩放、工具输出展开/折叠和切换会话都会更新按钮状态与定位。浏览历史时不会被新增输出拉回底部；“回到最新”按钮仍可恢复自动跟随。远程只读会话也支持这些纯浏览操作。

`npm run test:question-navigation` 验证目标选择、像素容差及滚动边界；`npm run test:question-navigation-smoke` 使用真实 Electron/Pi 和确定性本地模型，覆盖上下跳转、浮动位置、长输出、流式跟随、展开/缩放、会话切换及暗色/亮色/高对比主题。

## 可最小化的待执行消息浮层（GitHub 0.3.3 已发布）

- 展开面板右上角的 `−` 可以最小化；入口缩到聊天可视区左下角、Delivery mode／Open terminal 上方，显示数量及编辑／暂停／交付未确认状态。点击入口或键盘激活可重新展开，已有编辑器恢复焦点。
- 内容仅隐藏、不卸载：同一次最小化／展开保留未保存的文字、图片移除及编辑占用，不自动保存、取消、暂停或继续队列。折叠选择按窗口内的会话独立保留，新增消息不会强制重新展开；队列清空后入口消失，不增加跨重启持久化。
- 浮层改为锚定聊天可视区而不是输入框；打开终端后仍位于聊天底部。展开时为用户提问上下箭头及 Return to latest 预留独立区域，最小化入口不侵占中间／右侧导航；窄聊天列对 Return to latest 使用独立垂直位置；聊天区被终端／输入框压得很矮时，展开面板改为与导航横向分区，Return to latest 暂显示为带完整可访问名称的箭头，避免向上盖住会话标签。
- 只读远程窗口不渲染任何待执行队列的修改控件，原服务端权限和发送流程不变。
- 本机 Linux 隔离验证：类型检查、23 项 workspace/outbox 单测、23 项 health 单测、17 项 settings 单测及其他既有单测通过。真实 workspace GUI 测试覆盖鼠标命中上下箭头／Return to latest、键盘展开、6 组主题／语言、900／580 宽度（实测聊天列 260px）、打开终端及矮视口（实测聊天区 146px）、未保存文字／附件保留、切换会话、最小化期间自动发送且清空入口。原 question-navigation、remote、context-usage GUI 回归也通过；随后四个平台均完成源码及安装后原生验收，见 [0.3.3 记录](verification.md)。
- GUI 日志 `/tmp/spi-pending-gui-scoped.log`，截图目录 `/tmp/spi-smoke-ZXUrx9`，其中 `pending-panel-dark-zh.png` 同时展示最小化入口、上下箭头与 Return to latest，`pending-panel-short-viewport.png` 展示矮聊天区的边界处理。测试模型、工作目录、profile、显示器及进程均隔离，没有改动正式安装或当前窗口。
- 独立只读复核未发现阻塞；随后补测了实际 260px 聊天列和 146px 矮视口，并修正矮视口向上溢出的边界。范围仍是最小化／展开：不新增行内未保存编辑的跨会话／重启持久化；最小化时行内操作错误在重新展开后查看，摘要会显示已有的编辑、队列暂停和交付未确认状态。

## Editable outbox

The composer keeps both **Send** and **Stop** available during work. Normal/priority sends use a main-process-owned editable Outbox. 0.4.0 exposes native steer and follow-up as separate explicit modes:

- Idle: the next message is handed to Pi automatically.
- Busy/compacting: new text/images stay in the outbox, separately for each session. The floating panel is anchored to the chat viewport, outside chat scrolling, with its own bounded scroll area and reserved navigation space.
- Pending messages can be edited or cancelled. Opening an editor acquires an editing state so a message cannot execute its old content if the current task finishes while typing. Save releases that state; discard retains the original queued content. Removing an image during editing does not affect other attachments/drafts.
- **Normal (Outbox)** appends FIFO and remains editable/cancellable before handoff. **Priority (Outbox)** uses the Pi adapter's checked injection/front-of-queue behavior; when safe live injection is unavailable, it retains the queue's editing/pause/dispatch order rather than racing a handoff.
- **Steer** is an explicit native delivery, checked at the current owner/operation boundary; while a run is live Pi may accept it for that run. It is not an editable Outbox item and is not automatically replayed after a refusal or uncertain receipt.
- **Native follow-up** calls the native follow-up feature directly. If Pi accepts it into a queue, that authoritative observation appears in the **read-only native queue**, never as a second editable/retryable Outbox copy; a started/handled receipt does not invent a queued item. This differs from the old GUI's follow-up label for tail buffering. Stop restores only text/images actually returned in that one cancellation receipt; it does not invent returned attachments or roll back accepted actions.
- At the atomic handoff to Pi the row becomes non-editable, then disappears after acceptance. Already handed-off content cannot be individually retracted; stop the active session instead. An extension may consume a slash command without starting an agent run, which does not stall subsequent items.
- Stop pauses the remaining outbox before clearing/aborting Pi. Settlement does not silently restart it; choose **Resume queue**. Empty stopped queues allow a new explicit submission to start fresh.

Requests use per-submission IDs and per-item revisions. Repeated IPC submission/retries of the same ID do not create duplicate work; stale edits/cancels fail rather than pretending to retract an executing item. Draft acknowledgement clears only the captured draft/images, preserving text or attachments entered while submitting. There is no automatic resend fallback.

On uncertain delivery failure the item is retained, marked unconfirmed and the queue pauses. Check the conversation before editing/resuming: a lost acknowledgement does not prove Pi rejected the message, and removal cannot undo an already accepted action. Failed messages are never retried automatically.

Queues are **memory-only** (up to 50 items / 32 MiB per session), not saved into app configuration or Pi history before delivery. Cancelling a pending item does not execute it. Closing a tab with pending items asks before discarding them; normal app quit confirmation warns about pending messages. With quit confirmation explicitly disabled, closing/exiting still discards the in-memory queue. New/reopened sessions do not restore undelivered text. No queue contents or images are logged to public diagnostics.

## Verification

`npm run test:workspace-ui` covers FIFO/priority, edit holds, revision conflicts, cancellation/handoff races, pause/resume, session isolation, idempotent submission, uncertain failures, stale state replies, handled slash commands, compaction vs real settlement, payload limits, draft preservation and display-only path/split/session-row helpers.

`npm run test:workspace-ui-smoke` uses real Electron, real Pi RPC and a deterministic loopback model. A file-controlled owned tool holds the active task while messages are queued, cancelled and edited. It verifies the unedited/cancelled payloads never execute, the edited revision executes after release, the panel stays fixed during actual chat scroll, active rows/abbreviated paths and tab isolation, native divider dragging/content independence and restored ratios. All HOME/XDG/agent/workspace/profile data and display/PIDs are private to the test.
