# Cursor backend (ACP) / Cursor 后端（ACP）

Status: the Cursor backend talks to Cursor's own `cursor-agent acp` server using
the Agent Client Protocol (ACP v1). Each open sPi session owns one long-lived
`cursor-agent acp` process (sharing the ACP transport layer with the agy
backend). Pi remains the first/default backend. No Cursor binary is bundled,
installed or upgraded by sPi.

状态：Cursor 后端通过 Cursor 自带的 `cursor-agent acp` 服务（ACP v1）工作，每个打开的
sPi 会话持有一个常驻 `cursor-agent acp` 进程（与 agy 后端共享 ACP 传输底座）。Pi 仍为
默认后端；sPi 不安装、升级或附带 Cursor CLI。

## Usage / 使用

1. Install and authenticate Cursor's own `cursor-agent` / `agent` CLI yourself.
   Authentication, account, models, sandbox and permission configuration remain
   Cursor-owned. sPi never asks for an API key or runs login/logout/update.
2. Select **Cursor CLI** in the sidebar backend picker (its only profile is
   **ACP**), select a directory and click **New session**. The tab connects in
   the background; a fresh, unused tab can switch backends from the title bar
   without waiting.
3. Read and explicitly accept the current-generation **unprotected execution**
   notice before sending. Cursor has no sPi pre-execution gate: approval cards
   only appear when Cursor itself asks for confirmation.
4. Answer approval cards manually, or enable the session-local **YOLO** switch
   to answer them "allow once" automatically.

先自行安装并在终端登录 Cursor CLI；在左侧选择 **Cursor CLI**（配置档 **ACP**）后新建
会话，标签页在后台连接；未使用的标签页可随时在标题栏切换后端。首次发送前必须明确确认当前
会话代际的无保护执行提示。只有 Cursor 自己发出确认请求时才会出现审批卡片；可以手动回答，
也可以打开会话级 YOLO 自动回答“仅本次允许”。

Discovery checks PATH (preferring the unambiguous `cursor-agent` name) and
`~/.local/bin`, requires the Cursor brand in root `--help`, the hidden `acp`
entry in `help acp` (`Usage: cursor agent acp [options]` or
`Usage: agent acp [options]`) and a well-formed `--version`, and pins the
executable identity. Failed discovery is cached for five seconds (a changed
PATH/HOME invalidates the cache).

## Support matrix / 支持范围

| Feature | Current implementation |
| --- | --- |
| Persistent session & text submission | One long-lived `cursor-agent acp` process per session; ACP `session/prompt` (standard 1 MiB text bound) |
| Images in prompts | ACP image blocks when `promptCapabilities.image` is advertised (`png`/`jpeg`/`gif`/`webp`) |
| Streaming text / thinking | `agent_message_chunk` / `agent_thought_chunk` text content; other content types become one diagnostic |
| Tools & file diffs | `tool_call` / `tool_call_update` with native tool name, input, text/error output and `diff` file changes; oversized payloads are truncated instead of aborting the turn |
| Approvals & YOLO | `session/request_permission` linked to `toolCallId`/`toolName`, limited to `allow_once` / `reject_once`; persistent options are never offered or chosen |
| Mode option | Per-session `Agent` / `Plan` / `Ask` via `session/set_config_option` (`mode`) and `current_mode_update` |
| Slash commands | `available_commands_update` completion and invocation |
| Sidebar history & full replay | `session/list` (3 s bounded wait so other backends are never held back), `session/load` full transcript replay and `session_info_update` native titles |
| Stop | Sends ACP `session/cancel`, cancels pending approvals, pauses Outbox, and force-closes after 15 s if ignored |
| Recovery | **Recover session** spawns a fresh `cursor-agent acp` process (re-discovering updated launchers) and reloads the conversation via `session/load` |
| Active model display | Read-only display of Cursor's active model name in the title bar; switching is intentionally disabled because Cursor ACP's model change rewrites `~/.cursor/cli-config.json` globally |
| Delete session | Removes sPi's tab, pins and layout entries and closes the live session; Cursor CLI has no delete subcommand, so Cursor's own session storage is not touched |
| Outbox | Existing host-owned FIFO/priority queue, editing, cancellation, idempotency and paused-state semantics |
| Context usage | Supported dynamically if Cursor emits `usage_update`; otherwise stays unavailable |
| Steer/Follow up/native queue, compaction, AI naming, history rename | Unsupported; no prompts, tool actions or fake success used as substitutes |

**Stop is not proof that all external tools have stopped.** Background jobs may
outlive the turn or server. The cancellation receipt remains requested/unconfirmed
and the GUI warns about this.

**停止请求不等于证明所有外部工具都已结束。** Stop 会先暂停宿主队列并发送 `session/cancel`
（15 秒无响应则强制结束进程），返回值不冒充逐工具停止确认，界面会提示。

## Approval and YOLO semantics / 审批与 YOLO 语义

YOLO is enabled per session by the user. When Cursor sends an answerable tool
confirmation, sPi selects its one "allow once" option for the user. It never
changes Cursor permissions, sandbox or trust configuration and never chooses
"always allow". Requests without exactly one recognizable `allow_once` option,
or with a foreign session ID, are cancelled. Each reply is bound to the active
turn and request and can be submitted once; Stop, close, UI loss and the 120 s
timeout never produce a late allow.

## Boundaries / 实现边界

- Adapter: `src/main/agents/backends/cursor/` sharing `src/main/agents/backends/acp/connection.ts`;
  no Pi transport or configuration is reused.
- Execution uses the existing AgentManager consent/challenge and capability
  policy on enqueue **and** delivery, current ownership and live-UI checks.
- No `--force`, `--yolo`, `--trust`, `--sandbox`, `--approve-mcps`,
  login/update or arbitrary native-command forwarding. Only standard ACP
  methods (`initialize`, `session/list`, `session/new`, `session/load`,
  `session/set_config_option` for `mode`, `session/prompt`, `session/cancel`)
  are used, with `mcpServers: []`; unsupported server requests receive
  "Method not supported".
- Model selection is intentionally not offered: real testing against
  `cursor-agent 2026.09.02-c22c1a3` confirms `session/set_config_option` for
  `model` mutates Cursor's global `cli-config.json` and affects other sessions.
  The active model name is displayed read-only instead.
- If Cursor fails to connect (e.g. not logged in or timed out) or exits
  unexpectedly, the tab explains the cause and **Recover session** reconnects
  after `cursor-agent login` or launcher self-update.

## Remote v3 authority / 远程 v3 权限

Cursor is available to an already paired **controlling** v3 device. Existing
`open`, `executionConsent` and `acknowledgeExecution` calls require control
permission. A trusted controller can open a host Cursor session, confirm its own
generation-scoped challenge and send; **there is no additional host-local
confirmation**. Read-only viewers may list/subscribe/read only after the host
grants the session scope.

## Verification / 验证

Protocol evidence is the installed Cursor CLI `2026.09.02-c22c1a3`: `help acp`,
ACP v1 `initialize`, `session/list`, `session/new`, `session/load` replay,
`session/set_config_option` (`mode`), `available_commands_update`, image blocks,
`session_info_update` and `session/cancel`.

```sh
npm run test:cursor-backend
npm run test:cursor-gui-smoke
npm run test:cursor-remote-smoke
npm run probe:cursor-cli  # optional installed-CLI, isolated no-auth ACP handshake
npm run typecheck
npm run test:agent
npm run build && npm run test:agent-built
```
