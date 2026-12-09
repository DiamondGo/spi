# M4 Phase 8: packaged artifacts and install entry points / 正式产物与安装入口

**Status (2026-12-08 UTC):** Checks 8.1–8.6 have been recorded for the local Linux x64 candidate. This is the original roadmap’s Phase 8, not the [M3 Step 8 cutover regression](m3-step8-verification.md). The M3 acceptance commit is `e1917d0`; launch checks are in `55532e9`, and installed-artifact checks in `6201ae9`. No production runtime source changed in these checkpoints. This is not Phase 9 completion, M4 user acceptance, a version bump, or publication.

**状态（2026-12-08 UTC）：** 在本地 Linux x64 候选包范围内完成 8.1–8.6 验证与记录。这是总计划阶段 8，不是 M3 实施计划第 8 步。没有修改生产运行时代码，不代表阶段 9 或 M4 用户验收，不升版本、不发布。

## Gates and evidence / 门槛与证据

| Check | Result and evidence / 结果与证据 |
| --- | --- |
| **8.1** Production entry / 正式入口 | Reused M3’s formal Core registration audit, no-Pi Settings gate (fixture-injected, not real Pi), and real-Pi Settings/quit regression. Fresh installed smoke checked the real packaged native PTY, second-instance cwd forwarding and reuse of one session, and exit with confirmation disabled. / 复用 M3 正式 Core 注册审计、无 Pi 设置入口（测试宿主注入）及真实 Pi 设置/退出回归；本轮实装包复验原生 PTY、二次启动目录转发与单会话复用，以及关闭退出确认后的退出。 |
| **8.2** CLI and Pi entry points / CLI 与 Pi 入口 | Fresh launch tests checked the shipped Pi command handlers with a spawn stub: registration does not launch the GUI; managed Pi cannot recurse; unmanaged `/spi` requests a detached launch without signalling the caller. Installer tests cover one-argument cwd forwarding including spaces and clearing Electron dev flags. Real Pi loaded both shipped commands from the locally installed npm package; no live interactive TUI was used. / 新增命令处理器进程契约测试和安装器目录转发测试；真实 Pi 从本地 npm 安装包加载两个命令；未操作活跃交互式 TUI。 |
| **8.3–8.4** Resources and isolation / 资源与隔离 | Fresh [`phase8-artifacts.cjs`](../../scripts/phase8-artifacts.cjs) run matched **12** build files to the installed ASAR/external resources, checked the Core graph’s chunk hashes, scanned app-owned output and resource paths for known test-only markers, and verified unpacked PTY and icon presence. The npm dry-run manifest is allowlisted by the distribution suite. This is targeted isolation evidence, not a proof about arbitrary strings in third-party code. / 实装 ASAR 与外置资源逐字节匹配 **12** 个构建文件；检查依赖图 chunk 哈希、已知测试标记、原生模块与图标、轻量 npm 包文件白名单。 |
| **8.5** Real installed-app smoke / 真实实装回归 | **9/9** Linux distribution checks. Real Pi **1.8.0** installed sPi via an isolated, test-owned npm/Release mirror. The extracted app used its own production Core/preload and real Pi, proved native context replacement with zero model calls, then completed exactly **one** loopback request and projected its response. Native PTY, icons, renderer sandbox, and packaged relay startup off were also verified. No production backend or shared module was replaced. / 发行链 **9/9**；使用现有真实 Pi 1.8.0，从临时镜像安装 sPi 桌面包；原生上下文替换零模型调用，随后恰好一次回环请求并投影响应。 |
| **8.6** User-facing scope / 双语使用边界 | Use the guides below for capability, migration, approval, recovery, and compatibility behavior. / 下节统一索引能力、配置迁移、审批与反馈、恢复、远程与降级。 |

Fresh supplementary checks: launch/RPC **7**, launcher **12** plus the Pi extension process contract, downloads **16**, installer **47**, native-build **11** plus ASAR integrity checks, TypeScript, and privacy. The macOS integrity tests use fixtures; they are not macOS runtime acceptance. Earlier M3 evidence is indexed in the [interface audit](m3-interface-audit.md#92-本轮执行账本代码基准-a1c6fde), not labelled as a fresh Phase 8 run.

本轮另通过启动/RPC **7**、Agent launcher **12** 与 Pi 扩展进程契约、下载 **16**、安装器 **47**、原生打包 **11** 与 ASAR 完整性检查、类型检查及隐私检查。macOS 完整性检查使用测试替身，不算实机。M3 证据仅按原范围复用。

### Reproduction and artifact identity / 复现与产物标识

Run the launch, installer, native-build, and type checks, then build with `npm run dist`. Run `node scripts/phase8-artifacts.cjs dist/linux-unpacked/resources` against that output and `SPI_REQUIRE_RELEASE=1 npm run test:distribution` with an explicit `SPI_TEST_PI_PATH`, a private Xvfb, and isolated HOME, Pi, XDG, npm config and cache. Do not force npm offline: the harness serves a local registry. For the additional packaged assertions set `SPI_ASSERT_APP_ICON=1`, `SPI_ASSERT_RENDERER_SANDBOX=1`, and `SPI_ASSERT_REMOTE_ACCESS=1`.

复验应使用临时用户目录、独立 Xvfb 与本地测试源。`SPI_REQUIRE_RELEASE=1` 在无法实装复验时直接失败；普通模式仅完成两项预检时报告 `RESULT SKIPPED`，不计为 **9/9**。原始日志、两个一致的产物清单及外层归档摘要在本机 `.pi/verification/m4-phase8/20261208T051142Z/`（不随 Git 分发）。

| Local Linux x64 artifact / 本地证据 | SHA-256 |
| --- | --- |
| `spi-0.3.8-linux-x64.tar.gz` | `cc6a27523df826f3bca626d1896c3d1708a9ab83690cfa2e574aeded3317b4c8` |
| `release-manifest.json` | `11ef12bacbc43e8741ad44466f2f6508c160cabad21b04e314d72bfca4fa58a5` |
| installed and unpacked `app.asar` | `8e5defd5578a07c66d33681f89cf6071246fd8abdda48646f575f326f46bf535` |

## User-facing scope / 用户可见边界

- **Pi is the only production backend.** The standard workspace uses real Pi; fixture backends are not supported plugins. See [workspace UI](../workspace-ui.md) and [the capability matrix](m3-interface-audit.md). / **生产后端只有 Pi**；标准工作区以真实 Pi 运行，测试替身不是插件支持。
- **Configuration and approvals:** [state migration](../configuration.md) imports old layouts and pins without writing those fields back; [approvals and feedback](../extension-approvals.md) distinguish one-shot tool approvals from ordinary feedback. / 旧布局、置顶只导入、不写回；一次性工具审批与普通反馈分开。
- **Recovery, remote, and downgrade:** [recovery](../session-recovery.md) does not replay uncertain writes or reattach old PTYs. [Remote v3](../remote-access.md) needs both peers on v3; it does not auto-downgrade or delete compatible stored pairings. Older builds do not read the new state; old layouts remain the baseline, not a reverse sync of M3 changes. / 恢复不重放不确定写入、不挂回旧终端；v2/v3 不混用、不自动降级或清配对；降回旧版只见原旧布局，不会反向同步 M3 变更。
- **Not tested:** Linux arm64, macOS/Windows hardware, public download/npm installation, live provider or Dev Tunnels, and migration of real user configuration. No release tag, upload, push, or new packaging authorization is implied. / 未测其他平台实机、公开下载/安装、真实模型服务或隧道、真实用户配置迁移；本地测试包不是公开 Release。
