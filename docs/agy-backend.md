# agy backend (ACP) / agy 后端（ACP）

Status: the agy backend talks to Google Antigravity CLI's own `agy acp` server
(Agent Client Protocol v1). Each sPi session owns one long-lived `agy acp`
process. Pi remains the first/default backend. sPi never bundles, installs,
upgrades, logs in to or configures agy.

状态：agy 后端通过 Google Antigravity CLI 自带的 `agy acp` 服务（ACP v1）工作，每个
sPi 会话持有一个常驻的 `agy acp` 进程。Pi 仍为默认后端；sPi 不附带、安装、升级 agy，
也不替你登录或修改 agy 配置。

## Usage / 使用

1. Install `agy` and sign in from a terminal yourself. Accounts, models,
   permissions (`permissions.allow` in agy's settings), sandbox and plugins stay
   agy-owned.
2. Select **Antigravity (agy)** in the sidebar backend picker (profile **ACP**),
   choose a directory and click **New session**. The tab shows "connecting" until
   agy has opened the conversation.
3. Accept the current-generation **unprotected execution** notice before the first
   send. Approval cards only appear when agy itself asks; anything agy's own
   settings allow runs without an sPi card.
4. Answer cards manually or enable the session-local **YOLO** switch to answer
   "allow once" automatically. "Always allow" options are never offered, so sPi
   never writes agy permission settings.

自行安装 agy 并在终端登录。在左侧选择 **Antigravity (agy)**（配置档 **ACP**）后新建会话；
agy 打开会话前标签页显示“正在连接”。首次发送前需确认无保护执行提示。只有 agy 自己请求确认
时才出现审批卡片，agy 设置中已允许的操作不会经过 sPi。可以手动回答，或打开会话级 YOLO 自动
回答“仅本次允许”；“始终允许”选项不会显示，sPi 不会改写 agy 的权限设置。

## What works like Pi / 与 Pi 相同的能力

| Feature / 功能 | agy source / 来源 |
|---|---|
| Streaming text, thinking, tool calls with output, file diffs | `session/update` |
| Images in prompts | ACP image blocks (`promptCapabilities.image`) |
| Per-session model picker | `session/set_model` (verified session-scoped) |
| Mode option (Default / Accept edits / Auto / Plan) | `session/set_config_option` `mode` |
| Slash-command completion | `available_commands_update` |
| Context usage | `usage_update` |
| Manual compaction (context button, custom instructions, `/compact`) | `available_commands_update` (`compact`) + `session/prompt` `/compact` |
| Stop | `session/cancel`; pending approvals answer `cancelled` |
| Sidebar history and reopening with full transcript | `session/list`, `session/load` replay |
| Native titles | `session_info_update` |
| Recovery after exit/timeout | new `agy acp` process + `session/load` |
| Delete | `agy conversations clean --yes <id>` |

## Differences from Pi / 与 Pi 的差异

- **Delete is permanent.** agy has no trash; the dialog says so and its button
  reads "永久删除". Deleting first closes the open tab. A conversation agy no
  longer knows counts as deleted. 删除不可恢复，对话框会明确说明。
- **No rename.** Titles come from agy and cannot be changed. 标题由 agy 生成，不能改名。
- **No steering / native follow-up.** Messages sent while a turn runs wait in
  sPi's own queue. 运行中发送的消息进入 sPi 队列，本轮结束后再发。
- **Compaction runs through agy's `/compact` command.** Both the title-bar
  context button (left click or right-click for custom instructions) and typing
  `/compact [instruction]` send `/compact` as an ACP turn once agy advertises
  the `compact` command and unprotected execution has been confirmed; agy posts
  a short confirmation reply and updates context usage. 压缩上下文通过 agy 的
  `/compact` 命令执行，支持标题栏 Context 按钮、右键自定义指令和输入 `/compact`，
  并受无保护执行确认保护。
- **Model memory is sPi-owned.** agy resets a loaded conversation to its default
  model, so sPi stores each conversation's selected model in
  `<userData>/agy-sessions.json` (at most 500 entries) and re-applies it after
  loading. If that fails, a notice says the default model is used.
  agy 加载会话时会回到默认模型，sPi 记住每个会话选过的模型并在加载后重新设置。
- **No sPi pre-execution gate.** Like Cursor, agy is an unprotected backend: sPi
  cannot see or block actions agy's own policy allows, and Stop is a request
  (a server that ignores it for 15 seconds is terminated). 与 Cursor 一样，sPi 无法拦截
  agy 按自身策略放行的操作。

## Startup stalls / 启动卡顿

agy sometimes waits on Google services (`loadCodeAssist`) for tens of seconds
before answering `session/new` or `session/load`. sPi therefore connects in the
background with a 90-second limit; on timeout the tab explains the likely cause
and **Recover session** retries. If agy opens without a model list, the model
picker is disabled with a notice. The sidebar waits at most 3 seconds for agy's
conversation list so other backends' history is never held back; late agy rows
appear on the next refresh.

agy 启动时偶尔会因访问 Google 服务卡住几十秒。sPi 在后台连接，最长等待 90 秒；超时后提示
原因，可用“恢复会话”重试。没有拿到模型列表时禁用模型选择并提示。侧边栏最多等待 agy 列表
3 秒，不拖慢其他后端的历史显示。

## Discovery / 发现

PATH and `~/.local/bin` are searched for `agy`. `agy help acp` (printed on
stderr) must name the ACP stdio server and `--version` must be well formed; the
executable identity is pinned and rediscovered after a self-update. Failed
discovery is cached for five seconds.

## Verification / 验证

- `npm run test:agy-backend` (in `test:agent`): synthetic `agy` subprocess, no
  model calls.
- `npm run test:agy-gui-smoke`: production GUI with the synthetic `agy`.
- `npm run test:agy-backend-native`: real installed agy; makes a few short model
  calls in a temporary directory and permanently deletes that conversation.
