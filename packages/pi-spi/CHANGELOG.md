# Changelog

## 0.5.11

- YOLO 选择按会话持久化：重启 sPi 后重开会话时标题栏勾选与自动代答行为保持一致，关掉或关闭会话时清除。

## 0.5.10

- 助手输出以 Markdown 渲染（标题、列表含任务列表、表格、引用、链接、围栏代码块等），流式增量解析；复制仍给 Markdown 原文，选区给渲染文本。
- 新建会话默认后端与配置从侧栏移到设置（“新建会话默认”分组）；侧栏新建与打开目录默认使用该设置，未设置时回退第一个可用后端。

## 0.5.9

- 去掉无保护执行确认：Claude Code、agy、Cursor 会话不再显示确认横幅，新会话首条消息直接发送，重开已有会话也不再重复确认。安全门控未知时的拦截与投递阶段的界面存活／就绪／未停止检查保持不变。

## 0.5.8

- **新增 Claude Code 后端**：通过打包进应用的开源 ACP 适配器驱动自己安装并登录的 `claude`（2.1.327 及以上），应用内升级即可使用。支持按目录历史与完整回放、改名、永久删除、按会话选择模型／思考级别／快速模式／权限模式（不提供跳过权限）、原生插话（Steer）、提问表单卡片、单次审批与 YOLO、图片、斜杠命令、上下文用量、手动压缩、停止和恢复会话。
- 顶栏后端选框移到最左边，其后是模型选框。
- 修复 sPi 启动后几秒内对 agy 会话改名时侧栏历史不立即更新的问题。
- 修复所有 ACP 后端（Cursor、agy、Claude Code）中与应答同时到达的更新可能被丢弃，导致会话缺少斜杠命令补全和压缩的问题。

## 0.5.7

- **Antigravity (agy) 支持手动压缩上下文**：支持标题栏 Context 用量环左键直接压缩、右键输入自定义压缩指令，以及在输入框发送 `/compact [instruction]`；压缩执行前遵循无保护执行确认门禁，期间锁定模式切换与并发队列投递，支持 Stop 取消。
- **Cursor CLI 后端全面升级为常驻 ACP 架构**（与 agy 共享 ACP 传输层）：每个会话保持单个常驻 `cursor-agent acp` 进程，新增侧栏目录历史与重开完整回放、原生标题、`Agent`/`Plan`/`Ask` 会话级模式切换、只读当前模型展示（避免修改 Cursor 全局默认模型）、图片附件、斜杠命令补全、文件 Diff 展示与安全截断、审批卡片工具关联、放宽 64 KiB 输入上限、`session/cancel` 优雅停止与 **Recover session** 恢复会话。

## 0.5.6

- 修复：从标题栏后端选择把新会话切换到 Antigravity (agy) 时总提示“新会话尚未就绪”。现在仍在连接中的空会话也可以切换，新标签页先显示“正在连接后端…”，连接后即可输入，草稿和附件保留；连接失败的会话仍不能切换。

## 0.5.5

- 新增 **Antigravity (agy)** 后端：通过 `agy acp` 使用自己安装并登录的 agy，每个会话保持一个常驻进程。支持按目录列出和重新打开历史、按会话选模型（重新加载后恢复）、模式、图片、斜杠命令、上下文用量、原生标题、停止、审批卡片、会话级 YOLO 和恢复会话。
- 删除 agy 会话会执行 `agy conversations clean`，不可恢复，对话框会明确说明。
- agy 为无保护后端，首次发送前需确认执行风险；不支持改名和运行中插话。启动卡顿时后台连接最长 90 秒，超时可恢复。
- 异步连接的后端在能力确认后重新获取模型、命令和上下文用量；非 Pi 会话的退出提示不再写“Pi 进程”。
- npm 未发布 0.5.4，本版本同时包含 0.5.4 的 Cursor ACP 改动。

## 0.5.4

- Cursor 后端改为只使用 Cursor ACP 服务：移除非交互的 Cursor CLI 配置档，侧栏和标题栏新建的 Cursor 会话都支持审批卡片和会话级 YOLO。Cursor 会话使用 Cursor 当前默认模型，不提供会修改全局设置的模型切换。
- 删除 Cursor 会话只从 sPi 移除标签页、固定和布局记录并关闭会话，Cursor 自己的聊天记录保留。
- 修复真实 Cursor CLI 的 ACP 识别（0.5.3 可能判为不支持），修复一轮结束后的 Cursor 通知导致会话被封锁，标题栏模型下拉框支持“部分支持且有范围”的后端。
- 旧 Cursor CLI 配置档保存的标签页无法再打开，请关闭或移除；本次未发起真实模型请求，真实审批往返仍未验收。

## 0.5.3

- 新增可选的 **Cursor ACP (Preview)** 配置档：支持流式对话、原生会话续聊，以及对 ACP 工具确认的手动回复和会话级 YOLO 单次代答。
- YOLO 不修改 Cursor 权限、沙箱或信任，也不覆盖明确拒绝；默认 Cursor CLI 配置档和已有会话保持不变。
- 真实 Cursor 聊天与续聊已验证；审批往返通过夹具和桌面界面验证，尚未在真实 Cursor 工具确认上复现。

## 0.5.2 — 2026-12-12

- 模型下拉框旁新增当前会话的 backend 选择：全新会话首次发送前可切换 Pi／Cursor CLI，已使用或历史会话保持锁定。
- 安全替换空会话，保留目录、草稿、附件与标签位置，不迁移模型、YOLO 或执行授权；发送方式重置为普通排队。切换期间禁用编辑、发送和关闭，失败保留原会话。
- 同步、连接或 ready 临时异常仅暂时禁用切换，恢复后重新启用；复核失败显示可本地化的原因。顶部切换使用目标 backend 的第一个注册配置，需要其他配置时从侧栏新建。
- YOLO 移至 token／上下文百分比右侧；新增 store、界面及 Cursor／Pi 来回切换回归。远程仍为 v3，无状态迁移或审批权限变更。

## 0.5.1 — 2026-12-12

- 包含未公开 0.5.0 候选的全部 Cursor 与可靠性改动。0.5.0 标签保留，四平台门禁未全部通过，未公开 GitHub Release 或 npm。
- 队列 GUI 轮询等待可读快照：仅 `agent.snapshot: conflict` 作为临时边界，其他错误仍失败；不重试提示词、工具、队列写入或审批。生产队列与压缩语义不变。

## 0.5.0 — 2026-12-12 (unpublished candidate)

- 新增 Cursor CLI 后端：动态模型、流式正文／思考／工具、精确原生会话续聊和宿主队列。需自行安装并登录 Cursor，逐代明确确认无保护执行；不提供 sPi 逐工具审批或 YOLO，不绕过原生权限。Stop 不保证外部工具结束，真实 Cursor 服务端仍未验收。
- 修复远程静默断线：ping 写出后仅认可入站进展，持续流式事件不再让死连接续命；同设备重连可驱逐旧连接并恢复控制权，大快照排队和部分入站帧仍受保护。RPC 总超时不自动重放写入。
- 修复 Pi 思考选项、失败关闭／恢复的可管理状态、Cursor Stop 截断尾帧与 CLI 自更新后的模型查询；改进 Pi JSONL／RPC 增量读取和已拥有进程树清理。
- 修复复制选区、ANSI reset／扩展色、失效历史标签重开和草稿保留、过期补全及重复目录请求；加固设置落盘、更新路径和监听失败处理。
- 发布流程增加四平台 Cursor 本地／远程 GUI 夹具门禁；仍为远程 v3，无新状态迁移。macOS 为 ad-hoc 签名、未公证，Windows 不发布。

## 0.4.3 — 2026-12-11

- 包含 0.4.2 候选版的全部流式性能与审批定位改动。0.4.2 标签因 GUI 快照读取竞态未通过发布门禁，未公开桌面或 npm 包；保留原标签，不重写历史。
- 审批 GUI 回归遇到原生快照边界的临时 `conflict` 时等待可读快照；只重试只读查询，其他错误仍失败，不重放任何提示词、工具或答复。生产行为与候选版相同。

## 0.4.2 — 2026-12-11 (unpublished candidate)

- **流式渲染优化**：正文、思考与工具进度按固定 50 ms 合并界面通知，数据仍立即更新；输入、审批、错误和完成状态即时刷新。修复超长 Markdown 格式片段造成的递归栈溢出。
- **审批跟随执行显示**：待答与已处理提示放在对应工具下方并随正文滚动，不再集中堆在底部；重复工具名不猜配。可定位记录随正文保留，压缩移除旧执行时一并清理。
- 新增 500 条历史／5000 个分片的隔离性能门禁，以及审批定位、窄窗口、并行关联、超过 50 次执行和隐私回归。不改变审批权限或远程 v3 协议版本。

## 0.4.1 — 2026-12-10

- 修复工具输出末尾截断的 ANSI 控制序列可能导致聊天界面卡死的问题。继续显示控制序列前的普通文本，后续消息和工具输出可正常显示。

## 0.4.0 — 2026-12-09

- **标准 Agent 工作区**：界面、持久层和远程访问改为基于与后端无关的标准 Agent 层，生产后端仍只有 Pi，Pi 现有功能与执行保护不回退。
- **新状态文件 `spi-agent-state.json`**：布局和置顶从旧文件只读导入一次并保存私有备份；之后旧文件的修改只提示、不合并。Pi/Node 路径和配对仍在原文件。
- **远程 v3**：显式读/控权限、host 授予的会话范围、单一控制者。两台电脑都需升级到 0.4.0，0.3.x 对端会被明确拒绝；已有配对保留。
- **界面细节**：扩展通知可关闭且只显示最近几条；较早的审批结果折叠显示；输入法选词不再触发补全；粘贴图片不再同时粘贴文字；在其他窗口被关闭的会话保留草稿和历史引用；Pi 不可用时的命令行目录启动会等待，配置好 Pi 后再打开。

## 0.3.8 — 2026-11-21

- **`/compact` 执行压缩而不是发给模型**：RPC 模式下 Pi 不会把 `prompt` 里的 `/compact` 解析为内建命令，之前会把文本原样发给模型。现在发送恰好为 `/compact`（可带压缩指令）的草稿时直接走 compact RPC（与标题栏压缩按钮同路径）：成功清空草稿，失败保留草稿并提示，不能附带图片；正文中提及 `/compact` 的消息不受影响。

## 0.3.7 — 2026-11-21

- **目录路径可直接编辑跳转**：目录会话列表顶部的路径标题变为可编辑——点击后输入目录并回车即跳转到该目录（支持 `~` 展开）；目录不存在时弹出错误提示并留在原目录，Esc 取消编辑。
- **主窗口选中文字右键复制**：在主窗口（聊天区）用鼠标选中文字后右键，弹出仅含“复制”的菜单，点击即复制选区；无选区时行为不变，终端保留自己的右键菜单。

## 0.3.6 — 2026-11-20

- **Directory tree refreshes on re-expand**：折叠后重新展开目录时重新扫描该层内容，新建的子目录/文件会立即出现，不再需要重启应用。
- **Ctrl/Cmd+click multi-select session deletion**：目录会话列表与最近会话列表支持 Ctrl/Cmd+click 多选（普通点击仍打开会话并清空选择）。多选时右键只提供“删除 N 个会话”；确认对话框列出所选会话，逐个删除，单个失败不阻断其余并在对话框中报告。

## 0.3.5

- Fix slash-command completion dropping the leading '/': selecting a command from the '/' popup now keeps the slash-prefixed invocation in the draft, so sending it executes the Pi command instead of submitting it as plain text. File '@' completion keeps inserting the bare path.
- Steer now cuts in line: while a run is live it injects the message into Pi's native steering queue (delivered after the current turn's tool calls, before the next model call), and when idle it starts a run immediately — instead of waiting in the outbox for the session to become idle. Normal/follow-up sends keep the editable outbox. While an outbox handoff is in flight or outbox work is held, a steer keeps the outbox order at the front instead of racing the in-flight handoff. Stopping the run returns undelivered steering text to the draft.
- Retire the 0.3.3/0.3.4 picomatch build-only audit exception: upstream withdrew GHSA-fc5q-39xc-vjpf (2026-11-19) and the full audit now reports 0 high / 0 critical (8 moderate). Any high/critical finding blocks again for every version; the build-only module absence inventories for installer inputs and final ASAR/unpacked/helper artifacts remain mandatory under the no-build-dependencies policy.

## 0.3.4

- Fall back from GitHub REST API 403/429 to the same repository's official latest release manifest, retaining strict stable-version, exact-tag descriptor and checksum checks without credentials or mirrors.
- Reconcile recovery/check RPC replies as well as health events, with monotonic owner revisions so missed recovery events cannot strand an exited banner and late replies cannot overwrite newer work or failure. Replay verified owner health on task start/existing state reads without extra probing, polling, model requests or queue resume.
- Replace native `window.confirm` on session-recovery banner/menu actions with one visible in-window confirmation. Cancel/Escape stay passive; only explicit confirmation restarts Pi. Show recover-in-progress and retryable errors, retain read-only enforcement and existing draft/outbox protections. Exercise the actual confirmation in GUI tests rather than overriding `window.confirm`.

- Explicitly extend the user-approved picomatch build-only advisory exception to 0.3.4 pending an official dependency fix; keep full audit reporting, all other high/critical gates and mandatory artifact absence inventories. No automatic approval for future versions.

## 0.3.3

- Minimize the pending-message overlay into a lower-left counter above the composer controls; click or use the keyboard to restore editing without discarding unsaved text/images or changing delivery.
- Keep user-question Up/Down and Return to latest unobstructed in expanded/minimized states, narrow chat columns and short viewports with an open terminal. Preserve the collapsed preference independently per session; hide the dock when the queue drains. Read-only viewers never gain queue controls.
- Maintain GitHub as the primary update channel and a matching lightweight npm installer as a supported `pi install` first-install entry. Public availability is verified separately for both channels.
- Record a user-approved, 0.3.3-only exception for the unfixed picomatch build advisory GHSA-fc5q-39xc-vjpf. Other high/critical findings remain blocked; each native runtime and installer bundle must pass build-only dependency absence checks. This does not claim the upstream issue is fixed.

## 0.3.2

- Fix GitHub latest-release HTTP 415 by distinguishing JSON and binary Accept headers.
- Add stable update checks, a clickable exclamation mark beside Settings, GitHub-only architecture-specific download/verification/installation and explicitly confirmed restart. Preserve saved history/profile/pairings; never restart an active task without confirmation.
- Bundle the standalone installer in every desktop runtime. Bind metadata/archive layouts to exact version/target; preserve old runtimes and unrelated commands, validate Mac signatures, restrict update IPC to owning local windows, and protect directly relaunched runtimes from uninstall.
- Build and verify Linux x64/arm64 and macOS Apple Silicon/Intel natively and publish one complete canonical manifest. Mac remains ad-hoc signed and unnotarized; Windows stays deferred. No npm publication/authentication is needed for GitHub desktop releases or later GUI updates.
- Keep remote credential/Keychain checks behind an explicit Manage remote access action, so merely opening Settings or checking updates never blocks on unrelated system approval. Required remote credential protection is unchanged.
- Existing 0.3.1 launchers require the one-time 0.3.2 GitHub bootstrap; immutable historical npm/Release assets are not patched in place.

## 0.3.1

- Context ring/percentage next to Thinking, with current used/max tokens on hover. Click performs native Pi compaction; right-click opens optional instructions. Empty/busy/error/unknown-usage states are explicit, history refresh preserves drafts/outbox, and read-only remote viewers cannot compact. Uses Pi contextUsage, not cumulative token statistics.

## 0.3.0

- Local startup/passive remote badges no longer probe the OS keyring when hosting is disabled, preventing unattended Mac Keychain approval from blocking startup. Remote settings and enabled-host recovery still check credential protection; no plaintext identity fallback is added.

- Floating Previous/Next question arrows at the lower-right of the chat viewport navigate to the nearest offscreen user input. Arrows appear only when a target exists in that direction, keep fixed upper/lower slots, and update for streaming output, resized windows and expanded tools. Browsing history pauses automatic following; Return to latest restores it. Available in read-only remote views too.

- One remote connection controls the host at a time; other connections get a passive, read-only session viewer. Server-side fail-closed RPC allowlists block writes and terminal operations from viewers. The first connection controls; the oldest connected viewer takes over when it disconnects or is revoked, without reconnect takeover. Local windows are unaffected. Protocol v2 requires both ends to update; published v1 peers are not silently compatible.

- Remote settings list pending pairing invitations alongside paired online/offline devices. Closing and reopening Settings retains the pending entry; View pairing code retrieves the same code through a local-only API without regenerating it. Offers remain in-memory, single-use, cancellable and expire as before; only one pending offer is supported at a time.

- Linux x64/arm64 automatic installation and supplemental Mac Apple Silicon/Intel manual downloads. Mac packages are ad-hoc signed, not Developer ID signed or notarized. Both ends of a remote connection must update together; save drafts and fully quit old windows before reopening.

## 0.2.1

- Configurable single-use pairing code lifetime: default 1 hour, up to 60 days (1440 hours), with host-side validation and an explicit expiry display. Codes remain in-memory and are invalidated on quit, remote-access disable, cancellation or replacement; paired devices are unaffected.
- Fix macOS packaging of rebuilt websocket native addons before signing. Apple Silicon and Intel manual downloads require native build and installed-ZIP verification; ad-hoc signed, not Developer ID signed or notarized. Existing public assets remain unchanged.

## 0.2.0

- Remote access: open a window on one sPi desktop that drives another sPi host behind NAT/firewalls, relayed through Microsoft Dev Tunnels and end-to-end encrypted by sPi with Noise. One-time pairing codes, pinned keys, device revocation, reconnect with resync and automatic tunnel recreation. Requires the GitHub CLI signed in to the same account on both computers; local use never needs it. A paired device has full control of the host's sPi. Linux keyring required; macOS/Windows unverified.
- AI naming works on reasoning models that reject `reasoning: none`; failures show allowlisted categories only.
- Healthy sessions no longer show the connection banner; stale unresponsive state clears on real Pi progress; model and connection errors are shown once and separately.
- Linux x64/arm64 only. Save important drafts and fully quit the previous window before reopening.

## 0.1.5

- Passive RPC diagnostics only on send failure, blocked busy submissions or manual checks; no periodic/focus/network-restoration polling. Retain exited tabs and recover saved history/drafts/outboxes without replaying unconfirmed work.
- Toggle terminal visibility without restarting the PTY; add Copy/Paste/Select all/Clear/Hide/Close context menus while keeping OSC 52 clipboard writes blocked.
- Manual and current-model AI session naming, preview before Save, synchronized directory/recent/tab labels and latest native metadata scanning. AI requests are bounded, use no tools and do not add chat entries.
- Confirmed history deletion through the system trash, with project-file/path/header safeguards and no permanent-delete fallback. Failed trash retains the exited tab and its pending input for recovery.
- Persist normal window position/size and maximized state; recover visible bounds after display changes. Add native installed-runtime and clean public-install coverage for the new controls.
- Linux x64/arm64 only. Save important drafts and fully quit the previous window before reopening; installed binaries do not hot-update an already-running GUI.

## 0.1.4

- Fix new/history session startup when a desktop or already-running GUI has no usable Node on PATH (including stale nvm paths). Resolve compatible Node from PATH, adjacent/Pi-managed runtime locations or a bounded login-shell lookup, and prepend it only to the RPC child's environment without bypassing custom Pi launchers.
- Add Settings → Node.js path: browse/type, validate version/executable, save privately, clear to automatic. Changes apply to subsequently opened sessions without restarting existing sessions. Invalid/removed configured paths fail explicitly rather than silently falling back.
- Include exit code/signal and safe missing-Node/dependency classifications in startup errors; reject commands to already-exited children immediately. Do not put arbitrary extension stderr/credentials into IPC errors or pass RPC tokens to login/version probes.
- Reproduce the old 0.1.3 generic failure in an actual packaged GUI with no desktop Node, then test new sessions, private loopback replies, saved history reopening, manual fallback, persistence/restart, stale-path rejection and clearing to automatic. Run this new regression on both native Linux targets and clean public install tests.

## 0.1.3

- Show live runtime download percentage, transferred/total MiB and average speed every 10 seconds, followed by checksum/extraction/completion phases. Interactive npm lifecycle progress uses only its own controlling terminal when npm buffers script output; headless callers use stderr.
- Replace the 180-second large-archive deadline with a bounded 60-minute overall budget and a separate 60-second network-inactivity timeout. `SPI_DOWNLOAD_TIMEOUT_SECONDS` accepts 60–21600 seconds without changing npm/Pi settings.
- Resume interrupted archive transfers within the current installation with validated HTTP Range/If-Range; safely restart if the server ignores Range. Always verify the complete manifest size/SHA-256 before extraction or switching versions. No permanent download cache or cross-process resume is implied.
- Preserve previous installations on download/integrity failure. Add slow/stalled/disconnected-transfer, unsafe-response and real npm-buffered private-PTY progress regression tests; extend the public-install test's download allowance without extending GUI test timeouts.

## 0.1.2

- Linux x64/arm64 release containing the actual new editable buffer UI (not only Pi's native queue-count status).
- User-resizable persisted sidebar split, active directory/recent session highlighting and display-only home-path abbreviation.
- Main-process editable/cancellable outbox with fixed composer overlay, images, follow-up tail appends / newest-steer head insertion, Stop pause/resume and single-use submission/revision protection.
- Replace sPi permission modes/rule editor with a session-local YOLO checkbox: on automatically replies Allow once to compatible Pi tool approvals; off delegates to Pi without another sPi prompt. Legacy sPi permission files are preserved but no longer applied. Generic dialogs/direct blocks and Stop/close guards remain effective.
- Secondary processes exit before readiness; owning-window app quit uses the same confirmation/cleanup controller. Runtime sanitization preserves native helper modes and safe relative framework links.
- Published 0.1.0/0.1.1 assets remain unchanged. This public release is Linux-only; macOS/Windows public distribution remains deferred.

## 0.1.1

- Original female-spy silhouette icon for the application window, favicon and platform packages.
- Owned Linux desktop entry for default personal installs, with icon refresh on update/rollback and conservative uninstall.
- Preserve unknown/modified desktop entries and refuse symlink directories; validate desktop Exec escaping.

## 0.1.0

- Initial Pi launcher package and verified native desktop archive installer.
- Personal spi command, manual /spi and /spi-install commands, atomic version selection and rollback.
- Existing user preferences, Pi authentication and sessions remain separate from installation files.
