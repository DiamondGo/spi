# Configuration and privacy / 配置与隐私

## 当前 M3 开发分支 / Current M3 source (user-accepted, not released)

The formal source entry now uses the standard Agent GUI, new state coordinator and remote v3. **Pi is still the only production backend** (`pi` / profile `default`); the abstractions and synthetic backends are not a plugin loader. These source changes do not upgrade an installed release. See the [M3 interface/evidence audit](history/m3-interface-audit.md) and [technical verification](history/m3-step8-verification.md).

| 用户数据 / Data | 当前职责 / Current ownership |
|---|---|
| `spi-agent-state.json`（schema 1） | 本机 `local.layout` / `local.pinned`，以及 client 的 `remote[hostId].layout`；reference 为 backend/profile/opaque locator，不持久化 runtime ID、generation、可执行路径或凭据 |
| `spi-agent-state.legacy-<uuid>.json` | 一次迁移的规范化布局/置顶及来源摘要备份，不是认证文件或完整旧配置副本 |
| `spi-config.json` | Pi/Node 路径选择仍在本机保存；旧 `layout` / `pinned` 仅用于一次导入，之后不双写、不写穿 |
| `spi-remote-hosts.json` | 仍保存配对 host 元数据；pair/connect/forget 只原子修改相关 host 记录，保留旧 `layouts` 的原值或缺席及未知键；新布局不写这里 |
| `spi-settings.json` / `spi-window.json` | 每台电脑自己的外观/语言/退出确认与窗口几何；远程窗口不修改 host 的这类设置 |
| Pi 认证/模型/会话 | 继续归 Pi 管理；sPi 的新状态不复制秘密、provider 配置或 transcript |

初始化只通过 coordinator 完成：有效旧源仅导入一次；旧源损坏/不可读时显示全部问题，必须在本机主窗口显式选择跳过，关闭提示不等于授权。新文件损坏、未完成初始化或 schema 更新时拒绝覆盖，不静默重置；读/初始化/一次恢复完成前普通 autosave 不写。之后旧源变更只提示，不自动重导入或合并。

草稿、附件、Outbox、发送 nonce、YOLO/无保护知情确认、终端 attachment token 与审批完成摘要均为内存态，不承诺退出/崩溃后恢复。不确定交付不自动重发。忘记配对先提交配对删除；若新布局状态不可用，只提示清理跳过，不把已删除配对假报成完整失败。

**“旧字段不写穿”不等于“所有旧文件完全只读”**：Pi/Node 选择、配对元数据、外观/窗口文件仍有各自明确 writer。当前用户数据迁移只在隔离测试中验证，本轮不读取/迁移用户真实配置。

## Node.js runtime / 运行环境

0.1.4 adds **Settings → Node.js runtime**: optional absolute executable path, Browse/Save/Clear to automatic. It is validated before atomic private saving as `nodePath` in sPi's own `spi-config.json`; Pi/model/auth/shell configuration and the global PATH are unchanged. It applies to new/reopened sessions without restarting existing ones. Invalid saved paths fail explicitly. [Automatic detection, probes and launcher semantics](runtime-node.md).

## Public metadata / 公开发布信息

`release.config.json` contains the project's fixed public defaults: repository **`DiamondGo/spi`**, npm package **`spi-agent-gui`**. These identifiers are not credentials, and users do not need to find or substitute a package name. Linux desktop/npm 0.1.4 are public with verified version-pinned/latest clean Pi installs, including desktop Node recovery/manual-path settings. This fixes 0.1.2's slow-network timeout and adds live percentage output; [download behavior and limits](downloads.md). Future publications still require the maintainer's npm publishing authorization.

Only for a fork or local override, copy `release.config.example.json` to **`release.config.local.json`** and set identifiers you control. The local file is ignored. Precedence is environment (`SPI_RELEASE_REPOSITORY` / `SPI_NPM_PACKAGE`), local override, then public defaults. CI uses `github.repository` and an optional `SPI_NPM_PACKAGE` repository variable.

本项目默认仓库/包名已写死为上述公开值，无需为了安装填写配置。只有 fork 或覆盖时才复制 example 并修改 local 文件；真实凭据仍不得入库。`.env.example` 是变量说明，脚本**不会自动 source 任意 .env 文件**。

```bash
cp release.config.example.json release.config.local.json
# Optional override only; edit for your fork. Never copy credentials into it.
npm run dist:prepare
node scripts/distribution.cjs prepare --production
```

No token is needed for public installation. Use npm Trusted Publishing/OIDC for publishing when possible. If a token is necessary, inject it through a CI secret store or environment variable; `.npmrc.example` shows environment substitution only. A real `.npmrc`, `.env*` or signing key must not be tracked. Do not pass tokens as command-line arguments or print them in CI.

公开下载安装不需要发布 token。发布优先采用 OIDC；真实 `.npmrc`、`.env`、签名私钥等均被忽略。`.env.example` / `.npmrc.example` 使用空值、占位值或注释，不包含可用凭据。

## Installer options / 安装覆盖

- `SPI_INSTALL_ROOT` / `--install-dir`: owned installation root. Never use HOME, `/`, an arbitrary occupied directory or symlink root.
- `SPI_BIN_DIR` / `--bin-dir`: user command directory. Unknown/modified commands are not overwritten.
- `SPI_SKIP_INSTALL=1`: skip npm postinstall's automatic personal install.
- `SPI_RELEASE_REPOSITORY`: explicit public GitHub owner/repo if not embedded in the bootstrap.
- `--version`: pin a version; `spi update` explicitly follows the latest stable Release.

Defaults are documented in both READMEs. Shell profiles and PATH are never edited. Only the installer-owned binaries/launcher are removed by uninstall; sPi userData and Pi auth/sessions are outside its deletion scope. Close the app before uninstall. On Windows, the command prefers an external Node.js; if only bundled Electron is available, run uninstall through external Node/npx so the executing runtime is not deleted while locked. Old versions are retained to avoid breaking a running GUI; rollback swaps version selection, not user data.

默认路径见双语 README。卸载不删配置或 Pi 会话；升级不强杀进程，旧版本保留用于回退及避免破坏运行中的程序。异常退出可能留下安装锁，`spi doctor` 可显示锁位置；应先确认没有安装任务，再人工处理，安装器不猜测并杀进程。

`SPI_ALLOW_TEST_HTTP` and `SPI_RELEASE_BASE_URL` are reserved for isolated tests: only explicit loopback HTTP is accepted. Do not set them in production, examples or CI publishing jobs.

## YOLO and Pi session policy / YOLO 与 Pi 会话设置

Linux desktop 0.1.2 has a boolean YOLO switch, default off per new/reopened session. Off follows Pi's session rules/mode and adds no sPi approval; off does not force Pi to ask if it already permits an operation. On automatically sends a one-time Allow for narrowly compatible Pi tool prompts, without changing Pi's mode, model profile or permission files. Other questions/direct blocks remain effective. [Details and trust boundary](extension-approvals.md).

The previous sPi permission modes and rule editor are removed in source. Existing `spi-permissions.json` files are retained without reads/rewrites/deletion; they do not influence the new switch. No persistent YOLO default is saved. The session scanner respects `PI_CODING_AGENT_DIR`; without it, the normal personal Pi agent directory is used.

## Remote access and GitHub CLI / 远程访问与 gh（0.2.0 起）

Remote access originally shipped in 0.2.0; the current M3 Agent/v3 cutover is source-only, not a new release. It **depends on the GitHub CLI (`gh`) signed in to the same GitHub account on both machines**, because Dev Tunnels rejects GitHub tokens from third-party OAuth Apps. sPi reads `gh auth token` on demand, keeps it in memory only, never writes it to its own files/logs, and sends it only to the Dev Tunnels service. Local use never requires `gh`. Pairing keys and paired devices are stored in `spi-remote-identity.json` (encrypted with the OS credential store), `spi-remote-host.json` and `spi-remote-hosts.json` in sPi's userData. [Details, usage, risks and setup](remote-access.md).

远程访问从 0.2.0 起提供。它依赖 `gh`：两台机器都要安装并登录同一个 GitHub 账号。sPi 只在内存中临时使用 `gh auth token`，不落盘、不写日志，只发给 Dev Tunnels 服务；本地使用不需要 gh。配对密钥和设备列表保存在 sPi 用户数据目录下的 `spi-remote-identity.json`（用系统凭据存储加密）、`spi-remote-host.json` 和 `spi-remote-hosts.json` 中。

## Checks before staging or publishing / 提交与发布前检查

```bash
npm run check:privacy
git status --short
git diff --cached --stat
npm run dist:prepare
npm pack ./dist/npm-package --dry-run --ignore-scripts
```

Review candidate files, staged content, ASAR/bundled output, archive contents and screenshots. The local checker redacts values and checks common credential patterns, private endpoints and local home paths. CI additionally scans Git history with Gitleaks. Automated scanners are not proof that arbitrary sensitive information is absent; manual review remains required. The build strips node-pty compiler/dependency metadata before packaging and keeps only runtime files.

检查候选/暂存文件、打包产物和截图；扫描结果只报告位置与类别，不输出秘密原值。自动扫描不能识别所有私人信息，提交/推送前仍需人工审核。禁止上传本机会话、命令历史、认证、真实截图、私有主机/内网配置和诊断日志。公开截图只能用合成数据。

`.gitignore` does not remove previously tracked files or commits. If a secret has been staged, remove it from the index while retaining the working copy. If it entered history or was exposed, stop publishing, rotate the credential, and obtain approval before rewriting history. Never present adding an ignore rule as erasing an exposed secret.

`.gitignore` 不会清除已有索引/历史。发现泄露时先停止发布，保留工作副本地移出索引；已暴露的凭据需轮换，历史改写须单独授权。项目的历史本机计划、验证报告和临时脚本默认不进入 Git。
