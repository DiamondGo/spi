# Remote access and the GitHub CLI dependency / 远程访问与 gh 依赖

> **0.4.0 起：**改用标准 Agent GUI / 新持久层 / **远程 v3**（[发行说明](releases/0.4.0.md)）。下述 0.x 版本与 live Dev Tunnels/macOS 记录是历史证据，不能当作 v3 跨平台或真实中继验收。[当前接口与证据审计](history/m3-interface-audit.md)。

## 0.4.0 的 v3 边界

- 两端都必须支持 v3；v2/版本不符在握手时拒绝，**不静默降级，不删除已有有效配对，也不要求仅因升级而重新配对**。撤销/密钥变化后的重新配对仍是独立规则。
- 同一正式 `AgentApp` 渲染本地与远程窗口。会话/历史/目录读取/PTY 在 host；远程窗口的外观、语言与按 host 分开的布局在 client。Pi/Node 路径和本机更新只在相应电脑的本地主窗口管理，远程路径编辑器不显示，绕过界面调用也被拒绝。
- 当前 control 连接可以调用明确列出的标准 Agent 操作。viewer 只能 list/读 snapshot/增量/订阅、查看 catalog/pins/模型/命令/用量和 host 目录名称；点击已开历史只附着，不调用 open，不创建 writer。health-check 会改变校准/冻结状态，属于 control，不是 viewer 的被动读。
- 所有 `agent-terminal:*`（包括 get）都要求 control 和当前 owner；input/resize/ACK 还要求准确 generation、terminalId、attachmentToken。viewer 不镜像 controller PTY，同设备不同连接也不广播串流。恢复开始即关闭旧代 PTY，成功或失败都不重绑。
- read-only 是**连接角色**，不是永久受限的访客账号：control 断开/撤销后，最早仍合法在线的 viewer 可以自动晋升。只应配对你信任可获得 host sPi 控制权的设备；目录辅助读不是共享目录沙盒，历史/工具输出也可能包含敏感内容。
- 读/订阅/普通重连只做 list/subscribe/snapshot，不偷偷 reopen 或重放写。host 重启/绑定消失时保留不可用标签与输入，由用户显式选择重新打开/恢复。
- 已经被 host Outbox 接受的项归 host 会话，不归原提交连接；原 caller 离线不等于取消。后台交付仍需当前合法 UI/owner/Stop/健康/能力门控；没有合格 UI 则暂停，不自动继续。直接 steer/follow-up 的立即写仍检查本次调用 lease。
- 新布局在 client 的 `spi-agent-state.json:remote[hostId].layout`；host pins 在 host 自己的 `local.pinned`。旧 `spi-config.json` 的 layout/pinned 和 `spi-remote-hosts.json` 的 layouts 不双写。forget 先删除配对，再尽力清新布局，失败有 `layout-cleanup-skipped` 提示。
- 未列出的频道默认拒绝：旧 session/Pi/terminal DTO、raw JSON fallback、旧 layout 写、机器路径和 `agent-state:*` 不跨 v3 网络。权限、兴趣和 owner lease 在 handler/等待后/最终发送帧再次验证，不以禁用按钮为安全边界。

当前 Linux 私有显示、真实 Pi 1.7/launcher 1.8、本机确定性模型与 loopback v3 均有新证据；非 Pi/profile/无保护形状只由 fixture 证明。[完整验证范围](history/m3-step8-verification.md)。不把下面历史 Dev Tunnels 或其它平台的结果升级为 M3 通过。

**Status: new in Linux desktop/npm 0.2.0 (0.1.5 and earlier do not contain it).** [Release notes](releases/0.2.0.md). Pairing, the remote window, reconnects and revocation are covered by unit tests and a two-instance GUI test, run on Linux both on a loopback relay and against the live Dev Tunnels service. macOS/Windows are unverified.

**Summary (English).** Remote access lets one sPi desktop open a window onto another sPi host behind NAT/firewalls, relayed through Microsoft Dev Tunnels and end-to-end encrypted by sPi itself. **It requires the GitHub CLI (`gh`) to be installed and signed in to the same GitHub account on both machines.** Dev Tunnels rejects GitHub tokens issued to third-party OAuth Apps (`invalid_token`), but accepted the token from `gh auth token` in our tests. sPi reads that token on demand, keeps it in memory only and sends it only to the Dev Tunnels management/relay service. Local sessions do not need a GitHub account, `gh` or Dev Tunnels. From 0.3.2, desktop version checks contact the public GitHub release API without credentials.

## 连接存活检测与已知限制（0.5.0）

- 周期心跳默认在 15 秒没有入站进展后发起探测，以 45 秒静默超时判断死连接；同设备重连还会对旧连接发起静默超时不超过 5 秒的探测（ping 排队期间可被业务发送进展延长）。入站进展包括尚未收齐的加密帧，不要求先收到完整业务消息或 ping 回复。
- 成功写入本地缓冲区不代表对端在线。只有 ping 仍排在业务消息后、尚未开始写出时，业务帧的发送进展才可延长探测，避免健康连接在发送大快照时被误断开；ping 到达发送队首后，只认入站进展。持续推送小型流式事件不能替死连接续命。
- **已知 P3 限制（暂不修改）：**本地监听 socket 启动后的任何 `error` 都按监听失败处理，host 会断开现有远程连接并重启监听。因此 `EMFILE` 等暂时性的 accept 错误也可能连带断开所有在线设备；后续可区分可恢复的 accept 错误与真正的监听器失效。本地会话不受该监听重启影响。
- 确定性内存流／回环测试覆盖双向静默丢包下持续小事件、显式探测、大快照排队与入站部分帧，以及旧连接驱逐后的控制权接替。这些测试不等同于真实 TCP 缓冲耗尽、笔记本休眠或 Dev Tunnels 服务验收。

## 0.3.2：凭据检查按需触发

打开通用设置或检查更新不会检查远程访问的系统凭据存储，也不会触发钥匙串授权。点击设置中的“管理远程访问”后才挂载远程设置并检查凭据；启用／恢复远程托管仍保留原来的强制凭据保护检查，没有增加明文回退。新版本更新功能不依赖 `gh` 登录或 Dev Tunnels。

## 0.3.0：单远程控制端（已发布）

- 同一时间只有一个远程**连接**可控制 host，其他连接只读；即使同一设备打开多个连接也不能同时获得控制权。本机窗口不受此限制。
- 第一个完成认证及版本握手的连接获得控制权。它断开、主动关闭窗口或被撤销后，由最早仍在线的只读连接自动接替。重新连接不会抢占现有控制端。
- 只读端显示 host 已打开会话的历史和实时聊天/工具输出，可切换查看会话；不会启动/恢复 Pi 会话或创建终端。不能发消息、修改队列/模型/YOLO、回应审批、删除历史或执行终端操作。当前不镜像控制端的 PTY 画面。
- host 对每次调用实行只读白名单，对只读连接丢弃写入类单向消息；新 API 默认不对只读端开放。禁用按钮只是提示，不是安全边界。
- 已发出的操作不会因控制端断开而回滚，运行中的 Pi 工作也不会自动取消。
- 远程协议升级到 v2，两端均需更新；不与已发布的 0.2.1/v1 静默兼容，以免旧 host 缺少权限限制。
- 本地单元测试覆盖多连接互斥、写入拦截、只读订阅、FIFO 接替及重连不抢占；三实例回环 GUI 测试覆盖只读查看、IPC 绕过拒绝、控制权接替，以及原有终端重连行为。0.3.0 已在 Linux x64/arm64 和 Mac arm64/x64 原生 runner 上通过这些新权限 GUI 测试；真实 Dev Tunnels 的新权限规则尚未实测。

**实现状态。**

- **发布版本**：0.2.0 起包含远程访问。
- **已在 Linux 上验证**：
  - 单元测试；
  - 两个 sPi 实例通过本机回环中继的 GUI 测试：配对、远程会话、远程终端、断线重连、host 重启、撤销。
  - 同一套 GUI 测试在真实的 Dev Tunnels 服务上的实测（2026-11-11），另外验证了隧道被删除后自动重建、client 自动找回 host。
- **macOS 0.2.1** 已通过原生构建、安装后的运行时及回环远程 GUI 验收，见 [Mac 验收](macos-build.md)；Mac 真实 Dev Tunnels 服务尚未验证。Windows 未验证。

下文中 gh 的验证结果是实测。

## 一句话说明

远程访问依赖 **GitHub CLI（`gh`）**：host 和 client 两台机器都要安装 `gh`，并用 `gh auth login` 登录**同一个 GitHub 账号**。sPi 不提供自己的 GitHub 登录，也不会替你安装或登录 `gh`。

不使用远程访问时，本地会话不需要 `gh` 或 GitHub 登录，也不会连接 Dev Tunnels；0.3.2 的版本检测会匿名查询 GitHub Releases，不读取远程访问凭据。

## 为什么依赖 gh

Dev Tunnels 不提供登录，它只接受 GitHub 或 Microsoft 账号的用户 token（[Dev Tunnels security](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/security)）。官方 SDK 也不包含登录代码，应用必须自己提供 token。

我们尝试过让 sPi 注册自己的 GitHub OAuth App，用 device flow 让用户在 sPi 里登录。2026-11-11 实测结果：

| token 来源 | 申请的权限 | Dev Tunnels 结果 |
|---|---|---|
| sPi 自己注册的 OAuth App | `read:user` | 401 |
| sPi 自己注册的 OAuth App | `read:user read:org`（与 VS Code `code tunnel` 相同） | 401，响应头 `www-authenticate: github error="invalid_token"` |
| `gh auth token`（gh 2.102.0） | gh 默认登录的权限 | 通过：可以创建私有隧道、托管、连接、配对和重连 |

同一个账号、同样的权限，只因签发应用不同，结果从成功变成 `invalid_token`。因此可以判断：**Dev Tunnels 只接受它认可的应用签发的 GitHub token，第三方 OAuth App 不在其中。** 这一限制没有写在官方文档里，是根据服务端行为得出的结论。

sPi 不会借用 VS Code 或 `devtunnel` CLI 的应用身份（Client ID），因为那等于冒充其他程序。在可选方案中，`gh` 是已实测可用、并且用户最容易获得的一个。

## 安装和登录 gh（两台机器都要做）

1. 按 GitHub 官方说明安装 `gh`：[github.com/cli/cli#installation](https://github.com/cli/cli#installation)。
   - macOS：`brew install gh`
   - Windows：`winget install --id GitHub.cli`
   - Linux：按上面链接里各发行版的官方源安装。
2. 登录 github.com（不支持 GitHub Enterprise Server）：

   ```bash
   gh auth login --hostname github.com
   ```

3. 确认登录状态，并确认能取到 token。下面的命令只检查是否成功，不会把 token 打印出来：

   ```bash
   gh auth status --hostname github.com
   gh auth token --hostname github.com > /dev/null && echo ok
   ```

4. 两台机器必须登录**同一个** GitHub 账号。远程访问只支持 GitHub 账号，不支持 Microsoft 账号登录。远程隧道默认私有，只有创建它的账号能连接；账号不一致时，client 找不到 host。

`gh` 必须以运行 sPi 的同一个系统用户登录。sPi 按以下顺序查找 `gh`：

1. 图形界面的 PATH；
2. 登录 shell 的 PATH（Windows 上用 PowerShell 查找）；
3. 常见安装位置，例如 Homebrew、`/usr/bin`、snap，以及 Windows 的 `Program Files`。

如果 `gh` 装在非常规位置，需要确保登录 shell 能找到它。

## 使用方法

**在 host（被访问的电脑）上：**

1. 打开"设置 → 远程访问"，确认 GitHub CLI 显示"已登录"。
2. 勾选"开启远程访问"，等待状态变为"在线，等待设备连接"。
3. 点"添加设备…"，复制显示的配对码。0.2.1 的配对码默认 1 小时有效，可在生成前按小时设置为 1–1440 小时（最长 60 天）；0.2.0 固定为 10 分钟。只能用一次，连续 3 次握手失败后作废。它相当于临时密码，请通过你信任的方式带到另一台电脑，不要发到公开的地方。

**0.3.0 已发布（0.2.1 不包含）：** 设置的“设备列表”分别显示待配对、已配对但未连接和已连接设备。生成配对码后，即使关闭再打开设置，待配对项仍在列表中；点击“查看配对码”可重新查看/复制同一个码，不会生成新码或重置期限，也可直接取消。完成配对后设备自动保存，无需点击保存。待配对项只是邀请，尚不知道对方设备身份，因此显示为“等待新设备配对”；目前同时支持一个待配对项。

配对码只保存在 host 的内存中：重启 sPi、关闭远程访问、取消配对码或生成新码都会使旧码失效。设置较长有效期不会让它跨重启保留；已配对设备的连接不受配对码到期影响。长有效期会延长泄露风险窗口，请妥善保管。

**在 client（发起访问的电脑）上：**

1. 打开"设置 → 远程访问 → 连接到其他电脑"。
2. 粘贴配对码，点"配对并打开"。
3. 配对成功后会打开一个远程窗口，标题栏显示"远程：host 名称"。之后可以在"已配对的电脑"列表里点"打开"直接连接，不再需要配对码。

**远程窗口的行为：**

- **和本地窗口一样**：远程窗口与本地窗口使用同一套界面，会话、文件浏览、Pi 进程和终端都在 host 上。0.4.0 起 Pi/Node 路径只能在 host 的本地主窗口修改，不在远程窗口编辑；外观/语言则属于 client。
- **断线时**：窗口顶部显示"连接已断开，正在重新连接"。期间的操作会立即失败，不会排队，也不会在重连后自动重放。
- **重连后**：窗口自动从 host 重新加载会话内容。如果断开时间不长，终端也会恢复。
- **按电脑区分的设置**：外观、语言、退出确认和窗口布局属于每台电脑自己。远程窗口的布局按 host 分别保存在 client 上。
- **文件选择**：远程窗口不能弹出本机文件选择框，需要的路径请直接输入 host 上的路径。
- **host 的标题栏**：显示"N 台远程设备已连接"；退出 host 上的 sPi 时，确认框会提示这些设备将断开。

**撤销与移除：**

- **在 host 上撤销**：被撤销的设备会立即断开，之后不能再连接，远程窗口会提示"不再接受此设备"。要再次使用，需要重新配对。
- **在 client 上移除**：只删除 client 保存的连接信息。host 上的配对记录需要在 host 上撤销。

**远程设备打开的终端：**以下情况发生时，host 会关闭这些终端：

- 远程窗口被关闭；
- 设备被撤销；
- host 关闭了远程访问或退出；
- 连接意外断开超过 2 分钟。

## 本机保存的文件

以下文件都在 sPi 的用户数据目录里（与 `spi-settings.json` 同一目录），权限为仅当前用户可读写（0600）：

| 文件 | 内容 |
|---|---|
| `spi-remote-identity.json` | 本机的 X25519 私钥。先用系统凭据存储加密再写入：macOS 用钥匙串，Windows 用 DPAPI，Linux 用 GNOME Keyring 或 KWallet |
| `spi-remote-host.json` | 是否开启托管、隧道 ID 和端口、已配对设备的公钥和名称 |
| `spi-remote-hosts.json` | 已配对 host 的公钥、名称、隧道地址；M3 保留旧布局字段但不再写新布局 |
| `spi-agent-state.json` | M3 新状态：本机布局/置顶及 client 按 host 区分的远程布局；不含私钥、GitHub token 或 Pi/Node 可执行路径 |

这些文件里没有 GitHub token。Linux 上如果没有可用的系统密钥环，Electron 只能明文保存密钥（`basic_text`），这种情况下 sPi 拒绝开启远程访问，并在设置里说明原因。删除这些文件会清除配对关系，需要重新配对。

## sPi 如何使用 gh 的 token

- **按需读取**：sPi 只在需要访问 Dev Tunnels 时运行 `gh auth token --hostname github.com`，只在内存里缓存几分钟。
- **不落盘**：token 不写入 sPi 的配置、布局、日志、崩溃信息或任何文件，也不会显示在界面上。
- **只发给 Dev Tunnels**：token 只以 `Authorization: github <token>` 的形式发送给 Dev Tunnels 的管理和中继服务（`*.rel.tunnels.api.visualstudio.com`）。它不会发给已配对的远程设备，也不会出现在加密的数据通道里。
- **不改 gh 的配置**：sPi 不运行 `gh auth login`、`logout` 或 `refresh`，也不修改 gh 的任何配置。退出 gh 登录或在 GitHub 上撤销授权后，远程访问会停止工作。
- **权限偏宽**：这个 token 是 gh 自己的，权限也由 gh 决定。gh 默认登录会授予 `repo`、`read:org`、`gist` 等权限，远超 Dev Tunnels 的实际需要。sPi 不会用它调用 GitHub API，但持有它的程序理论上能访问你的仓库。这是选择 gh 方案的代价。

## 隧道与流量的隐私边界

- **微软看得到的**：你的 GitHub 账号身份、隧道 ID、连接时间和流量大小。
- **微软看不到的**：会话内容、终端输出、文件和提示词。远程连接的全部流量都在 sPi 两端之间用 Noise 协议加密，中继只转发密文。
- **公钥不经中继交换**：配对时 host 显示一次性配对码（0.2.1 默认 1 小时，可配置至 60 天，只能使用一次），你手动把它带到 client。双方的公钥在配对时固定下来，之后中继无法冒充任何一方。
- **完整控制权**：已配对的设备等同于拥有 host 上的 sPi 权限，包括终端和 YOLO。不用的设备应在 host 上撤销。

## 不可用时会发生什么

| 情况 | 结果 |
|---|---|
| 没有安装 gh | 设置里提示安装方法，远程访问开关和配对输入不可用；本地功能不受影响 |
| gh 未登录 | 设置里提示运行 `gh auth login`，开关和配对输入同样不可用 |
| 已开启托管后 token 失效或中继连不上 | host 在设置里显示原因，并在 15 秒到 5 分钟之间逐步拉长间隔自动重试；本地会话继续运行，不会被中断 |
| host 离线或网络中断 | client 的远程窗口显示断线提示并自动重连，间隔从 1 秒逐步增加到 30 秒 |
| host 的隧道被删除或过期 | host 下次开启时自动新建隧道；client 通过隧道标签重新找到 host，无需重新配对 |
| 两端账号不一致 | client 连接不到 host（私有隧道只对创建它的账号开放） |
| host 撤销了设备或重置了密钥 | 远程窗口提示"不再接受此设备"，停止重连，需要重新配对 |
| Linux 没有系统密钥环 | 远程访问不可开启，设置里说明原因 |
| Dev Tunnels 不再接受 gh 的 token | 远程访问不可用，需要换用其他登录方式或中继（见下） |

## 测试

- `npm run test:remote`：单元测试，覆盖以下内容：
  - Noise 握手：用 cacophony 和 snow 的官方测试向量核对，测试向量摘录在 `scripts/fixtures/noise-vectors.json`；
  - 分帧、篡改检测、配对码、RPC；
  - gh 读取逻辑：使用假的命令执行器，不会运行真实的 `gh`；
  - host 的鉴权，以及断线重连和撤销。
- `npm run test:remote-smoke`：当前源码启动相互隔离的 host/client/observer Electron 实例，以真实 Pi + 标准 Agent/v3 通过回环中继验证配对、远程会话/终端、viewer、断线重连、host off/on、撤销与晋升；同时拒绝旧 native/v2/layout-write 旁路。需要 Xvfb；没有安装时，可以用 `SPI_XVFB_BINARY` 指定 Xvfb 程序的路径。
- `npm run test:remote-live`：同一套 GUI 测试走真实的 Dev Tunnels 服务，使用本机已登录的 gh 账号，会在该账号下临时创建隧道。回环测试里的"中继断线"步骤在这里跳过，改为测试"隧道被删除后 host 自动新建、client 自动找回"。测试结束时删除隧道并确认已删除；中途失败也会尝试删除，删不掉时会提示去手动删除带 `spi-remote` 标签的隧道。token 只在内存中使用，不打印、不写入文件。
- **测试模式**（两种模式都只在未打包的开发版本中生效，发布版会忽略这个变量；测试模式下密钥以明文保存在测试用的临时 profile 里，不使用系统密钥环）：
  - `SPI_TEST_REMOTE=loopback`：把中继换成本机 127.0.0.1，不联系 Dev Tunnels，也不读取 gh 的 token。
  - `SPI_TEST_REMOTE=devtunnels`：使用真实中继，供 `test:remote-live` 使用。

## 风险与后续替代

- **未公开的行为**：Dev Tunnels 接受 gh 的 token 没有官方文档承诺，随时可能变化。sPi 把登录部分做成可替换的接口，备选方案是用官方 `devtunnel` CLI 登录，并签发只对单条隧道有效的 token。
- **预览服务**：Dev Tunnels 仍是公开预览服务，官方定位是开发测试用途。
- **服务额度**：每用户 10 条隧道、每月 5 GB 流量，超出后无法付费扩容（[限额](https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/azure-subscription-service-limits#dev-tunnels-limits)）。sPi 每台 host 只占用 1 条隧道。
- **第三方依赖**：远程访问使用微软官方的 Dev Tunnels TypeScript SDK（MIT 许可），会增加约 18 MB 依赖。其中间接依赖 `uuid` 有一条中等级别的 npm 审计告警，目前没有修复版本；SDK 更新后会跟进。
- **可换中继**：远程连接的传输层与 Dev Tunnels 解耦。如果需要，可以换成 Tailscale、iroh 或自建中继，加密、配对和远程窗口都不用重写。
