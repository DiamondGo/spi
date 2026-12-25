# Claude Code backend (ACP) / Claude Code 后端（ACP）

Status: the Claude Code backend talks ACP v1 to the open-source
[`@agentclientprotocol/claude-agent-acp`](https://github.com/agentclientprotocol/claude-agent-acp)
adapter (0.119.2), which drives your own installed `claude`. The adapter ships
inside sPi as one bundled script (`spi-claude-agent-acp.mjs` in the app
resources), so an in-app upgrade delivers it with no npm step. Each sPi session
owns one adapter process, run by sPi's own Electron in Node mode. Pi remains the
first/default backend. sPi never installs, upgrades, logs in to or configures
Claude Code.

状态：Claude Code 后端通过开源适配器 `@agentclientprotocol/claude-agent-acp`（0.119.2）
以 ACP v1 驱动你自己安装的 `claude`。适配器已打包进 sPi 安装文件（应用资源中的
`spi-claude-agent-acp.mjs`），应用内升级即可获得，无需 npm。每个 sPi 会话持有一个适配器进程，
由 sPi 自带的 Electron 以 Node 模式运行。Pi 仍为默认后端；sPi 不安装、升级 Claude Code，
也不替你登录或修改其配置。

## Requirements / 前提

- Claude Code **2.1.327 or newer** installed as `claude` (PATH, `~/.local/bin`,
  `~/.claude/local`, `~/.npm-global/bin`; on macOS also Homebrew paths) and
  signed in from a terminal. The adapter's ~300 MB platform binary is not
  bundled; your own `claude` is used through `CLAUDE_CODE_EXECUTABLE`.
- Accounts, models, permission rules, hooks, MCP servers, plugins and skills
  stay Claude Code-owned (`~/.claude`).

需要自行安装 **2.1.327 及以上**的 Claude Code（命令名 `claude`）并在终端登录。适配器约
300 MB 的平台二进制不随 sPi 分发，sPi 通过 `CLAUDE_CODE_EXECUTABLE` 使用你自己的
`claude`。账号、模型、权限规则、hooks、MCP、插件与技能均由 Claude Code 自己管理。

## Usage / 使用

1. Select **Claude Code** in the sidebar backend picker (profile **ACP**),
   choose a directory and click **New session**.
2. Accept the current-generation **unprotected execution** notice before the
   first send. Approval cards appear only when Claude Code itself asks;
   anything its own permission rules or mode allow runs without an sPi card.
3. Answer cards manually or enable the session-local **YOLO** switch to answer
   "allow once" automatically. "Always allow" is never offered, so sPi never
   writes Claude Code permission rules.

在左侧选择 **Claude Code**（配置档 **ACP**）后新建会话。首次发送前需确认无保护执行提示。
只有 Claude Code 自己请求确认时才出现审批卡片；其权限规则或模式已允许的操作不会经过 sPi。
可手动回答或打开会话级 YOLO 自动“仅本次允许”；“始终允许”不会显示，sPi 不改写权限规则。

## What works / 支持的能力

| Feature / 功能 | Claude Code source / 来源 |
|---|---|
| Streaming text, thinking, tool calls with output, file diffs | `session/update` |
| Images in prompts | ACP image blocks |
| Per-session model, thinking level, fast mode | `session/set_config_option` (`model`, `effort`, `fast`) |
| Permission mode (Manual / Accept edits / Plan / Auto) | `session/set_config_option` `mode` |
| Steering: send while a turn runs and Claude reads it mid-turn | `_session/steering` |
| Questions (`AskUserQuestion`) as form cards | `elicitation/create` (form mode) |
| Slash-command completion | `available_commands_update` |
| Context usage | `usage_update` |
| Manual compaction (context button, custom instructions, `/compact`) | `/compact` as an ACP turn |
| Stop | `session/cancel`; pending cards answer `cancelled` |
| Sidebar history and reopening with full transcript, model and mode | `session/list`, `session/load` replay |
| Rename (open or closed sessions) | `session/set_title` |
| Delete | `session/delete` |
| Recovery after exit/timeout | new adapter process + `session/load` |

## Differences from Pi / 与 Pi 的差异

- **Delete is permanent.** Claude Code removes the transcript; the dialog says
  so and its button reads "永久删除". Deleting first closes the open tab.
  删除会移除 Claude Code 的会话记录，不可恢复。
- **Bypass permissions is hidden.** The `bypassPermissions` mode is never shown,
  so sPi cannot switch it on. If a session is already in that mode, the mode
  picker shows it as unset. 不提供“跳过权限”模式。
- **Steering is native.** Choosing **Steer** in the send-mode menu delivers the
  message into the running turn; when nothing runs it starts a normal turn.
  Normal/priority sends still wait in sPi's queue. 插话（Steer）由 Claude Code 原生送入
  当前轮；普通/优先发送仍在 sPi 队列中等待。
- **Questions.** Single choice, multiple choice, free text, numbers and yes/no
  are supported; an optional "Other" text field accompanies choice questions.
  Questions that ask you to open a URL are declined. 支持单选、多选、文本、数字和是否题；
  要求打开链接的提问会被拒绝。
- **Plans are not shown separately.** Claude Code's plan/todo updates are not
  rendered; the transcript still shows its text. 计划/待办列表不单独显示。
- **No sPi pre-execution gate.** Like Cursor and agy, Claude Code is an
  unprotected backend: sPi cannot see or block what its own rules allow, and
  Stop is a request (an adapter that ignores it for 15 seconds is terminated).
  sPi 无法拦截 Claude Code 自身规则放行的操作；停止为请求，15 秒无响应会强制结束进程。

## Startup and sign-in / 启动与登录

sPi connects in the background with a 60-second limit; on timeout the tab
explains it and **Recover session** retries. A signed-out Claude Code shows a
notice asking you to run `claude` in a terminal to sign in. The sidebar waits at
most 3 seconds for Claude Code's session list, so other backends' history is
never held back.

后台连接最长 60 秒，超时后可用“恢复会话”重试。未登录时提示在终端运行 `claude` 登录。
侧边栏最多等待 Claude Code 列表 3 秒，不拖慢其他后端。

## Packaging / 打包

`npm run build` bundles the adapter with esbuild into `out/main/claudeAgentAcp.mjs`
(about 4.5 MB). The build fails if a platform binary would be included. License
texts of the bundled packages go to `claudeAgentAcp-NOTICES.txt`. Both ship as
extra resources (`spi-claude-agent-acp.mjs`, `spi-claude-agent-acp-NOTICES.txt`)
and are checked by `scripts/distribution.cjs`. The bundle contains the adapter
(Apache-2.0), `@agentclientprotocol/sdk`, `diff`, `zod` and
`@anthropic-ai/claude-agent-sdk`, which is distributed under Anthropic's own
terms (see the notices file).

## Verification / 验证

- `npm run test:claude-backend` (in `test:agent`): synthetic adapter and `claude`
  subprocesses, no model calls.
- `npm run test:claude-gui-smoke`: production GUI with the synthetic adapter
  (`SPI_TEST_CLAUDE_ADAPTER`, honored only by unpackaged builds).
- `npm run test:claude-backend-native`: the built bundle under Electron against
  your real `claude`; makes a few short Haiku calls in a temporary directory and
  permanently deletes that conversation.
