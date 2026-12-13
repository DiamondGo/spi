# Cursor CLI backend / Cursor 命令行后端

Status: initial CLI integration included starting with **0.5.1** (not in 0.4.3;
0.5.0 was an unpublished candidate).
Pi remains the first/default backend. The default CLI profile's real provider
path remains unverified. ACP Preview has a separate authenticated chat check;
fixture tests do not establish real approval coverage. No Cursor binary is
bundled, installed or upgraded by sPi.

状态：首轮 CLI 接入，从 **0.5.1** 起包含（0.4.3 不含，0.5.0 为未发布候选）。Pi 仍为默认后端；默认 CLI
配置档的真实模型请求仍未验收，ACP 预览的真实聊天与夹具审批证据见下文。sPi 不安装、升级或附带 CLI。

## Usage / 使用

1. Install and authenticate Cursor's own `cursor-agent` / `agent` CLI yourself.
   Authentication, account, models, sandbox and permission configuration remain
   Cursor-owned. Prepare any required workspace trust/permissions in the native
   CLI for that directory; sPi does not add `--trust` to skip this step. sPi never
   asks for an API key or runs login/logout/update.
2. In a build containing this implementation, select **Cursor CLI** in the
   sidebar backend picker, select a directory and click **New session**.
3. Cursor's headless protocol does not provide sPi's per-tool pre-execution gate
   or a host-controlled approval response channel. Read and explicitly accept
   the current-generation **unprotected execution** notice before sending.
   This is not an approval of an individual tool and does not change Cursor's
   own native settings. YOLO remains disabled.
4. Model choices are queried from the CLI's `--list-models`, not a provider/model
   table in sPi. This metadata command can contact Cursor's service; it is not a
   model inference request. Failed/unrecognized lists do not become editable
   model choices. Without an explicit GUI selection, the CLI uses its native
   configuration. A known selection is passed as `--model` for the next turn.

先自行安装并在终端登录 Cursor CLI；在左侧选择 **Cursor CLI** 后新建会话。
首次发送前必须明确确认当前会话代际的无保护执行提示：它不是逐工具审批，不改变
Cursor 原生权限或沙箱，也不会启用 YOLO。默认配置档 **Cursor CLI** 保留现有
模型列表与非交互行为。在新会话的配置档下拉框选择 **Cursor ACP (Preview)**，
可使用下文的手动确认与会话级 YOLO；该配置档使用 Cursor 当前原生模型设置。

Discovery checks PATH (preferring the unambiguous `cursor-agent` name) and
`~/.local/bin`, validates root `--help`, the dedicated `agent --help` shape and
`--version`, and pins an executable identity plus the prompt route. The chat
entry must advertise the prompt action without a subcommand tree; missing or
unexpected help fails closed, with no fallback to the root prompt parser.
A removed/replaced launcher triggers fresh discovery before sending or listing
models; failed rediscovery fails closed without starting a task. No manual Cursor executable-path setting is provided in
this initial implementation. Discovery may execute an unrelated executable's
`--help` when falling back to the generic `agent` name before it can reject the
brand. Real paths are deduplicated within a probe and failed discovery is cached
for five seconds (a changed PATH/HOME invalidates the failure cache). No task,
login or update command is used for discovery.

## Default CLI profile support matrix / 默认 CLI 配置档支持范围

| Feature | Current implementation |
| --- | --- |
| Text submission | Native `--print --output-format stream-json --stream-partial-output agent -- <prompt>` through the dedicated chat action; one owned CLI process per turn |
| Streaming text / thinking | Standard blocks; reconciles native segment summaries and final text without duplicating deltas |
| Tools | ID-addressed native start/completion, explicit args and recognized text output; unknown formats diagnose rather than expose raw JSON |
| Outbox | Existing host-owned FIFO/priority queue, editing, cancellation, idempotency and paused-state semantics |
| Models | Native list format only; opaque public keys resolve back to a discovered native ID |
| Resume | Uses the exact observed native chat UUID with `--resume`, never `--continue`; one live sPi owner per native UUID |
| Saved layout | Existing standard backend/profile/reference state; reopening does not send/replay a prompt |
| Snapshot | Output observed by this open sPi session; no private Cursor database scraping |
| Stop | Requests termination of the owned CLI/process group, escalates if needed, pauses Outbox and waits for CLI close before task settlement |
| Per-tool approvals / YOLO | Unsupported: no host response channel; no force/approval flags are introduced |
| Images, native Steer/Follow up/queue, manual compaction, context usage, commands, AI naming, history rename/delete, recovery | Unsupported/unverified; no prompts, tool actions or fake success used as substitutes |
| History catalog/pinning | No native history enumeration API used; prior Cursor chats are not scanned/imported into Recent/Pins |

**Stop is not proof that all external tools have stopped.** Background jobs may
outlive the CLI. The cancellation receipt remains requested/unconfirmed and the
GUI warns about this. The same limitation applies to UI loss and shutdown. sPi
cannot claim the protection guarantees of the Pi bridge for Cursor.

**停止 CLI 不等于证明所有外部工具都已结束。** 后台任务可能继续存在。Stop 会先
暂停宿主队列，再请求终止自己启动的进程；返回值不冒充逐工具停止确认，界面会提示。
UI 消失时会尽快请求停止 CLI，但不能承诺此期间没有工具执行，故这些安全能力明确
标记为不支持，而不是伪称与 Pi 的临时保护桥相同。

When reopening a saved native chat, Cursor can use its own prior context on the
next prompt, but this protocol has no history read method. The GUI shows a notice
that only new output from the current open session is available. It does not
invent an empty native history or replay old messages to reconstruct it.

续聊恢复使用 Cursor 的原生上下文，但 CLI 没有已验证的历史读取接口；界面会明确
提示只展示本次打开后产生的输出，不把旧消息重发给模型来“补历史”。

## Cursor ACP (Preview) / Cursor ACP 预览配置档

**目标是复用 sPi 的聊天和审批交互，不是把 Cursor 的终端界面包装成聊天后端。**
本机 `2026.09.02-c22c1a3` 的帮助只在 `--print` 下公开 `stream-json`；
`persist` 公开的是持久会话的列出、连接和停止，并未公开结构化的审批请求／回复。
原生 `--yolo` 是 `--force` 的别名，由 Cursor 自己决定是否运行命令，不等同于
sPi 在同一审批点替用户批准。以上是该版本公开帮助的结论，不排除其他版本或官方
接口提供额外能力。

**已验证的接入入口：**同一版本的 `cursor-agent help acp` 确认可启动 ACP 服务，
尽管根帮助没有列出该子命令。`npm run probe:cursor-cli -- --acp` 在临时目录和
隔离环境下通过双向标准流完成 ACP v1 `initialize`，随后确认无凭据的 `session/new`
返回认证错误。CLI 宣告会话加载、列表和图片能力；探针不把这些声明当成端到端结果。
探针不登录、不发送模型任务。另一次已认证的临时工作区验证确认了真实 Cursor 首轮
流式输出、同一会话 ID 续聊，以及服务器在结束后需要由宿主回收。真实标记文件任务
直接执行、没有发出 `session/request_permission`；审批往返目前只在协议夹具和正式
Electron GUI 上完成了验收，不能保证实际 Cursor 对某项操作一定会发出确认。

**sPi YOLO 的产品语义：**由用户按会话开启；后端发出可回答的工具确认时，sPi
替用户选择「仅本次允许」或等价的继续选项。不因 YOLO 开关而更改后端权限、沙箱
或信任配置，不选择「始终允许」。后端原本就允许的操作无需回答；明确拒绝的操作
没有可代答的确认，保留原拒绝。换句话说，不同后端权限预设不改变 sPi 的**代答
规则**，但仍可能改变后端是否发出确认或允许执行。只有当前调用的确认可以代答；
缺少可识别的一次性允许选项时不会自动批准。对于仅提供持久操作或格式歧义的请求，
sPi 回复取消，不将其模拟为一次性同意。

- **传输：**专用帮助确认后，固定启动 `cursor-agent acp`；每轮一个受管进程，
  使用 ACP v1 的双向标准流。续聊用观测到的会话 ID 调用 `session/load`，不重放
  提示、不重复呈现加载期间的历史。ACP 预览没有自动回退到 CLI 或 PTY。
- **审批：**原生请求映射到通用审批卡片。每条回复绑定活动进程和请求，只可提交
  一次；停止、关闭、界面丢失和超时不会导致迟到的允许。已验证范围为原生确认的
  代答能力，不是覆盖 Shell、文件写入、MCP 等所有路径的执行前保护。仍保留独立的
  执行风险确认，不使用原生强制放行，也不修改原生权限。
- **尚未对齐：**模型选择、历史浏览、斜杠命令、附件、上下文用量及当前轮
  Steer／Follow up 不属于本预览支持范围。正常排队仍通过已有 Outbox 实现。

## Boundaries / 实现边界

- Adapter: `src/main/agents/backends/cursor/`; no Pi transport or configuration is
  reused. Production registration is alongside Pi in `applicationCore.ts` via
  `applicationServices.ts`.
- Execution uses the existing AgentManager consent/challenge and capability
  policy on enqueue **and** delivery, current ownership, live-UI checks and the
  one manager-owned Outbox. Snapshots, reconnects and reads never drain/replay
  native actions.
- No `--force`, `--yolo`, `--trust`, `--sandbox`, `--approve-mcps`, login/update or
  arbitrary native-command forwarding. Cursor native policy remains in effect;
  it may reject interactive operations in headless mode.
- The fixed argv route is `... --print --output-format stream-json
  --stream-partial-output [--resume <id>] [--model <id>] agent -- <one prompt>`.
  **Root `-- <prompt>` is unsafe:** Commander still dispatches an operand equal
  to a subcommand, including hidden `upgrade`/`install`/worker commands that are
  absent from public help. The adapter first selects the verified leaf `agent`
  action; prompt text is neither rewritten nor used to select a root command.
  The fixture models both parsing stages and tests visible names, aliases and
  hidden commands. This is not a blacklist of help-visible commands.
- Initial prompt size remains limited to 64 KiB UTF-8 to bound OS argv use; local
  process-list visibility remains an argv limitation. stdin was not enabled:
  this CLI reads it after authentication and trims it, and logged-in stdin
  end-to-end behavior has not been accepted. No shell interpolation is used and
  prompts are not copied into diagnostic logs.
- Private sPi bridge tokens and Node/Electron preload flags are not forwarded.
  Cursor credentials/settings are neither read directly nor rewritten by sPi;
  the native CLI itself retains its normal account/configuration behavior.
- Frames are bounded at 2 MiB, total stdout at 64 MiB per run, observed text and
  thinking at 2 MiB per turn (1 MiB per block), 1024 calls / 4096 blocks per turn.
  Malformed/oversized/session-mismatched output stops that run and fences further
  submissions. stderr/provider failures become code-only standard errors.
- A result frame alone does not settle a task; the owned CLI must close. Unknown
  or absent completion is not success. Native chat ownership is in-process sPi
  bookkeeping, not a cross-process lock or an OS sandbox for another Cursor TUI.

## Remote v3 authority / 远程 v3 权限

Cursor is available to an already paired **controlling** v3 device, not only to
host-local windows. Existing `open`, `executionConsent` and
`acknowledgeExecution` calls require control permission. A trusted controller
can open a host Cursor session and confirm its own generation-scoped challenge;
**there is no additional host-local confirmation**. After confirmation, Cursor
headless mode can use its native tools, including host file writes and shell,
without sPi per-tool approval. Pairing/control must therefore be treated as full
host execution authority, just as controlling devices can approve Pi tools.
Do not pair an untrusted device. Cursor-native permission/sandbox policy remains
in effect, but is not an additional sPi access-control boundary.

已配对的 v3 **控制端**可以在主机上创建 Cursor 会话、为自己的当前代际挑战确认，
随后发送可使用主机文件和 shell 工具的任务；**不会再要求主机本地弹窗确认，也没有
sPi 逐工具审批**。配对并获得控制权等同于信任该设备执行主机操作，不能把无保护确认
误认为“必须本地人在场”。不可信设备不应配对。Cursor 原生权限和沙箱继续生效，但
不替代 sPi 的设备访问控制。

Read-only viewers may list/subscribe/read only after the host grants the session
scope. They cannot open, request/acknowledge consent or submit; a copied
controller challenge does not grant them control, including after a controller
has already confirmed. The dedicated loopback smoke uses real Electron,
preload, Noise/v3 services, production Cursor adapter and a temporary CLI fixture
to exercise these boundaries; it does not exercise online Dev Tunnels or a real
Cursor model.

## First-turn failure / 首轮失败限制

If the first task exits without an observed native chat ID and without an owned
Stop/resource-limit stop, the session remains fenced (`exited`), including an
initial authentication failure. After resolving Cursor login/trust, close the
tab and open a fresh Cursor session. An owned Stop before `init` permits a later
explicit send to start a new chat, but does not claim that no side effect or
external tool exists. There is no automatic retry/replay or inferred recovery,
and no stderr authentication-text heuristic.

## Evidence / 验证

Protocol evidence is the installed Cursor CLI `2026.09.02-c22c1a3` help/version
and its headless/model-list producer. The old public Cursor CLI documentation
URLs currently redirect to unrelated Grok material; those commands/protocols were
**not** substituted for this Cursor implementation. Other CLI output versions
remain unverified and are handled conservatively. `probe:cursor-cli` reproduces
root `-- help` dispatch and verifies that `agent -- help` reaches chat auth
instead, under an isolated HOME with no inherited credentials and a fixed
loopback endpoint. It runs no login/update or inference and does not substitute
for logged-in model acceptance. Owned notices carry standard notification codes;
readable `message` text is retained only as a fallback for older peers.

```sh
npm run test:cursor-backend
npm run test:cursor-gui-smoke
npm run test:cursor-remote-smoke
npm run probe:cursor-cli  # optional installed-CLI, isolated no-auth parser check
npm run probe:cursor-cli -- --acp  # optional installed-CLI, isolated no-auth ACP handshake
npm run typecheck
npm run test:agent
npm run build && npm run test:agent-built
```

The dedicated test runs real subprocesses producing a **synthetic** Cursor wire
protocol; the GUI smoke uses the real production entry/adapter/preload/renderer
and a temporary CLI fixture on an isolated PATH, HOME and private Xvfb display.
It verifies backend selection, denied sends before consent, disabled YOLO, dynamic
models, Unicode/summary handling, tools, two turns with exact native resume,
layout references, Pi/Cursor switching and Stop. The fixture is not imported or
bundled into the production application.

本地 Linux x64 初轮结果：26 项 Cursor 专项、完整 `test:agent` / `test:agent-built`、
类型/构建、正式 Cursor GUI、既有 Pi 审批 GUI 和通用 Agent/PTY/恢复/只读 GUI 回归
通过；本机只读探测确认 CLI 版本为 `2026.09.02-c22c1a3`。隐私与差异检查通过。
本地证据：`.pi/verification/cursor-backend/20261211T164729Z/`。

`510c029` 评审修正：30 项 Cursor 专项、16 项 GUI 组件、完整 Agent/构建产物、本地
Cursor GUI、三实例真实 v3 回环权限与流式测试、既有 Pi 审批 GUI 均通过。已安装 CLI
的无凭据 probe 复现根入口误分派，并验证专用聊天入口中的 `help` 和 `--help` 都进入
认证检查而非帮助分派；没有真实模型请求。修正证据：
`.pi/verification/cursor-review-510c029/20261211T221412Z/`。

本轮验证不调用真实模型，不访问用户 Cursor 会话库，不修改用户 Cursor/Pi 认证或
权限配置。协议/进程测试与正式 GUI 夹具通过，不等于真实 Cursor 服务端、用户工作区
原生权限、macOS/Windows 实机或安装版验收；真实模型端到端验证需另行授权。
