# Cursor backend (ACP) / Cursor 后端（ACP）

Status: the Cursor backend talks to Cursor's own `cursor-agent acp` server using
the Agent Client Protocol (ACP v1). The earlier non-interactive
`--print --output-format stream-json` profile (0.5.1–0.5.3) has been removed.
Pi remains the first/default backend. No Cursor binary is bundled, installed or
upgraded by sPi.

状态：Cursor 后端只通过 Cursor 自带的 `cursor-agent acp` 服务（ACP v1）工作。
0.5.1–0.5.3 中基于 `--print --output-format stream-json` 的非交互配置档已移除。Pi
仍为默认后端；sPi 不安装、升级或附带 Cursor CLI。

## Usage / 使用

1. Install and authenticate Cursor's own `cursor-agent` / `agent` CLI yourself.
   Authentication, account, models, sandbox and permission configuration remain
   Cursor-owned. sPi never asks for an API key or runs login/logout/update.
2. Select **Cursor CLI** in the sidebar backend picker (its only profile is
   **ACP**), select a directory and click **New session**. A fresh, unused tab
   can also switch to Cursor from the title-bar backend picker.
3. Read and explicitly accept the current-generation **unprotected execution**
   notice before sending. Cursor has no sPi pre-execution gate: approval cards
   only appear when Cursor itself asks for confirmation.
4. Answer approval cards manually, or enable the session-local **YOLO** switch
   to answer them "allow once" automatically.

先自行安装并在终端登录 Cursor CLI；在左侧选择 **Cursor CLI**（唯一配置档为 **ACP**）
后新建会话，未使用的新标签页也可以从标题栏切换到 Cursor。首次发送前必须明确确认当前
会话代际的无保护执行提示。只有 Cursor 自己发出确认请求时才会出现审批卡片；可以手动回答，
也可以打开会话级 YOLO 自动回答“仅本次允许”。

Discovery checks PATH (preferring the unambiguous `cursor-agent` name) and
`~/.local/bin`, requires the Cursor brand in root `--help`, the hidden `acp`
entry in `help acp` (`Usage: cursor agent acp [options]` or
`Usage: agent acp [options]`) and a well-formed `--version`, and pins the
executable identity. A removed/replaced launcher triggers fresh discovery
before sending; failed rediscovery fails closed and reports an unresponsive
transport until the launcher returns. Failed discovery is cached for five
seconds (a changed PATH/HOME invalidates the cache). Discovery may execute an
unrelated executable's `--help` when falling back to the generic `agent` name.

## Support matrix / 支持范围

| Feature | Current implementation |
| --- | --- |
| Text submission | ACP `session/prompt` with one text block; one owned `cursor-agent acp` process per turn; argv is fixed to `acp` |
| Streaming text / thinking | `agent_message_chunk` / `agent_thought_chunk` text content; other content types become one diagnostic |
| Tools | `tool_call` / `tool_call_update` by native ID, with `kind`, `rawInput` and text output; unknown formats diagnose rather than expose raw JSON |
| Approvals | `session/request_permission` becomes a standard approval card limited to `allow_once` / `reject_once`; persistent options are never offered or chosen |
| YOLO | Session-local; answers only the current request with its single `allow_once` option; ambiguous requests are cancelled |
| Outbox | Existing host-owned FIFO/priority queue, editing, cancellation, idempotency and paused-state semantics |
| Resume | `session/load` with the observed session ID; replayed history is not re-rendered; one live sPi owner per native session |
| Saved layout | Standard backend/profile/reference state; reopening does not send/replay a prompt |
| Snapshot | Output observed by this open sPi session; no private Cursor database scraping |
| Stop | Signals the owned process group and escalates; pauses Outbox; waits for process close before settlement |
| Delete session | Removes sPi's tab, pins and layout entries and closes the live session; Cursor's own session storage is not touched |
| Model selection | Not offered: Cursor ACP's model switch rewrites Cursor's global default model, so turns use the current Cursor default |
| Images, Steer/Follow up/native queue, compaction, context usage, commands, AI naming, history list/rename, recovery | Unsupported; no prompts, tool actions or fake success used as substitutes |

**Stop is not proof that all external tools have stopped.** Background jobs may
outlive the server. The cancellation receipt remains requested/unconfirmed and
the GUI warns about this. The same limitation applies to UI loss and shutdown.

**停止进程不等于证明所有外部工具都已结束。** Stop 会先暂停宿主队列，再请求终止自己启动的
进程组；返回值不冒充逐工具停止确认，界面会提示。

When reopening a saved session, Cursor uses its own prior context on the next
prompt, but the GUI only shows output observed in the current open session and
says so. It does not replay old messages to reconstruct history.

续聊恢复使用 Cursor 的原生上下文；`session/load` 回放的历史不会重复显示，界面会提示只
展示本次打开后产生的输出。

## Approval and YOLO semantics / 审批与 YOLO 语义

YOLO is enabled per session by the user. When Cursor sends an answerable tool
confirmation, sPi selects its one "allow once" option for the user. It never
changes Cursor permissions, sandbox or trust configuration and never chooses
"always allow". Operations Cursor already allows produce no request; operations
Cursor denies have nothing to answer. Requests without exactly one recognizable
`allow_once` option, or with a foreign session ID, are cancelled or fail the turn.
Each reply is bound to the active process and request and can be submitted
once; Stop, close, UI loss and the 120 s timeout never produce a late allow.

sPi YOLO 由用户按会话开启：Cursor 发出可回答的工具确认时，sPi 替用户选择唯一的“仅本次
允许”。不修改 Cursor 的权限、沙箱或信任配置，不选择“始终允许”。Cursor 原本就允许的操作
不会来问；明确拒绝的操作没有可代答的确认。缺少唯一一次性允许选项或会话 ID 不符的请求会被
取消或使本轮失败。

## Boundaries / 实现边界

- Adapter: `src/main/agents/backends/cursor/`; no Pi transport or configuration is
  reused. Production registration is alongside Pi in `applicationCore.ts`.
- Execution uses the existing AgentManager consent/challenge and capability
  policy on enqueue **and** delivery, current ownership and live-UI checks.
- No `--force`, `--yolo`, `--trust`, `--sandbox`, `--approve-mcps`,
  login/update or arbitrary native-command forwarding. Only `initialize`,
  `session/new`, `session/load` and `session/prompt` are called, with
  `mcpServers: []`; other server requests receive "method not supported".
- Prompts travel as JSON-RPC text and are limited to 64 KiB UTF-8. Private sPi
  bridge tokens and Node/Electron preload flags are not forwarded.
- Frames are bounded at 2 MiB, total stdout at 64 MiB per run, observed text and
  thinking at 2 MiB per turn (1 MiB per block), 1024 tool calls / 4096 blocks per
  turn. Malformed, oversized or foreign-session traffic stops the run and fences
  further submissions; resource limits stop only that turn.
- A final response alone does not settle a task; the owned process must close.
  The server keeps running after its final response, so sPi reaps it; UI hints
  sent after the final response are ignored.
- Native session ownership is in-process sPi bookkeeping, not a cross-process
  lock or an OS sandbox for another Cursor client.

## Remote v3 authority / 远程 v3 权限

Cursor is available to an already paired **controlling** v3 device. Existing
`open`, `executionConsent` and `acknowledgeExecution` calls require control
permission. A trusted controller can open a host Cursor session, confirm its own
generation-scoped challenge and send; **there is no additional host-local
confirmation**. Pairing/control must therefore be treated as full host execution
authority, just as controlling devices can approve Pi tools. Read-only viewers
may list/subscribe/read only after the host grants the session scope.

已配对的 v3 **控制端**可以在主机上创建 Cursor 会话、为自己的当前代际挑战确认并发送任务；
**不会再要求主机本地确认**。配对并获得控制权等同于信任该设备执行主机操作。只读查看端只能
在主机授权后读取。

## First-turn failure and migration / 首轮失败与迁移

If the first turn fails before Cursor returns a session ID (for example an
authentication error from `session/new`) and was not stopped by the user or a
resource limit, the tab is fenced (`exited`). After `cursor-agent login`, close
the tab and open a fresh Cursor session. There is no automatic retry or replay.

Sessions saved by the removed CLI profile (profile ID `default`) cannot be
reopened; their native chats live in a different Cursor store. Close those tabs
or remove them from sPi; Cursor's own data is not touched.

首轮在拿到会话 ID 之前失败（例如未登录）的标签页会被封锁；登录后关闭并新建会话即可。
已移除的 CLI 配置档（ID 为 `default`）保存的会话无法再打开，请关闭或从 sPi 移除。

## Evidence / 验证

Protocol evidence is the installed Cursor CLI `2026.09.02-c22c1a3`: `help acp`,
the ACP v1 `initialize` handshake and an authentication error from credential-free
`session/new` (`npm run probe:cursor-cli`, isolated HOME, loopback endpoint, no
login or inference). The server advertises session load/list and image prompts;
those declarations are not end-to-end evidence. An earlier authenticated
temporary-workspace check confirmed real streaming, same-session continuation and
that the server must be reaped by the host; a real file task ran without a
`session/request_permission`, so real approval round trips are only covered by
the protocol fixture and the formal Electron GUI.

```sh
npm run test:cursor-backend
npm run test:cursor-gui-smoke
npm run test:cursor-remote-smoke
npm run probe:cursor-cli  # optional installed-CLI, isolated no-auth ACP handshake
npm run typecheck
npm run test:agent
npm run build && npm run test:agent-built
```

The dedicated test runs real subprocesses speaking a **synthetic** ACP server;
the GUI smoke uses the real production entry/adapter/preload/renderer and the
same fixture on an isolated PATH, HOME and private Xvfb display. Neither calls a
real model, reads the user's Cursor sessions or changes Cursor/Pi credentials or
permissions.
