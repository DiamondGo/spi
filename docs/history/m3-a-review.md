# M3 A 包评审修订（基线 cca56e4）

本轮处理用户提出的 4 项 P1、4 项 P2，验证完成后用户明确授权 amend 进原 A 包提交。**授权仅限本轮 A 包评审修订；未开始 B/C，不切换正式 GUI/v2 或持久层/v3，不合 main/推送/发布，也不代表 M3 验收。** 原 A 包、M2、预跑失败证据保持原时点；本轮使用独立新报告，不直接沿用 cca56e4 的通过结论。

## P1

1. **Opaque 命令 ID**：新增 shared `agentCommandName/agentCommandCompletions`。展示、过滤、插入、compact 去重及 slash 匹配来自 label；只有 invokeCommand 参数使用 opaque ID。点击补全显式选中索引，避免旧闭包选择。store fixture 用 `/help` 与非等名 ID；实际 GUI 用 `/menu-review` 与 opaque key 验证菜单、Tab、调用及零模型/Outbox fallback。
2. **App remote 状态**：App 构造 store 注入 getRemoteWindow/onWindowChanged；组件 remoteWindow 直接来自 store。初始角色未确认时 fail-closed，初始查询与 push 有 revision/epoch 防覆盖；bootstrap 不在角色未知时提前恢复。断线失效 replica，重连/晋升只读 list/subscribe/snapshot，不自动 open。只读初连按相同 main journal 协议只附着已存在绑定、未命中项标不可用保留，不执行保存项创建；之后晋升不会重做 writer 恢复。只读 valid initialized/restoring 可看 live 视图，不被写恢复遮罩锁住。
3. **改名权威与通知**：Pi live 管理和历史 live rename 共用 PiBackendSession.rename，成功 RPC 后以 host-owned get_state 更新 projection 并发 state delta，不依赖原生额外通知。durable agent:rename 在 caller 后验前经 catalog 协调发标准 renamed，别名无法确认/状态不可用也不吞已提交 live identity 的通知。renderer catalog handler 仅使目录/置顶数据失效，绝不克隆或补写 replica 快照；后续事件不再覆盖回伪造旧名。
4. **写结果分类**：Agent API 共用显式只读白名单决定 withSession 的 uncertain。rename/model/option/compact/naming/automation/队列编辑等成功语义写后的 caller 失效统一为 delivery-uncertain；写前最终拒绝仍不宣称效果。manager.rename 显式 uncertain=true；已接受 close 的 management 清理 runAgentBackground，但仍由当前管理 owner/代际防误关 replacement。

## P2

5. **Pin/无伪 owner**：removePinnedReferences 判空；bootstrap 提供被动 isLocalReady 与 ready-gated pins.remove，等价 pin 删除不再绕 bootstrap。catalog 不调用 view('__catalog__')，workspace 不再释放伪窗口。初始化前拒写、坏文件保原文、移除 pin 不改 layout 都有回归。
6. **Canonical locator**：Pi applyState 仅在 durable file 存在时用既有 canonicalPiFilePath realpath，和 checkedSessionFile 规范相同；只规范文件 identity，不改 native cwd。目录 symlink Native state + alias/canonical openOrAttach 测试要求同一 binding、无额外 writer。
7. **Availability**：settings 区分 available/unavailable/unknown（缺字段同 unknown），reason 只显示本地受控中英文文案；未知 reason 不回显。组件覆盖三态、缺字段、私有 reason marker 和中英显示。
8. **Launcher revision**：Core 维护单调 selectionRevision，成功保存 Pi/Node 路径后递增，失败保存不递增。discovery 之后及 validate()/spawn 前同时比较 revision 和当前磁盘值；A→B→A 也拒绝过时选择，现有 writer 不重启，不声明跨进程 CAS/外部文件监听。

## 后续 P3：自动启动路径的发现缓存（基线 253fd43，按授权 amend）

每次 spawn 重做 which/登录 shell 的退化已在工作树修订：Core 实例拥有一个正结果/同选择 single-flight，键为 selectionRevision + 当前手动 Pi/Node 路径。相同选择且入口仍存在时，自动 create/recover/availability 复用发现路径；成功保存 piPath/nodePath 时失效，缓存入口消失或原先缺失的手动入口出现时重新发现，以保留手动优先级。只缓存路径，不缓存 Node/资源校验或完整 invocation，既有 spawn validate 保留。迟到 lookup 不能覆盖/清除新 flight，失败/null 不作永久缓存，因此之后安装或修复仍能被发现。构造无发现/配置 I/O，无全局 cache、TTL 或文件监听。

旧 GUI 的显式 `pi:find` 保留重新发现/重试语义，不纳入自动缓存；冷启动至多是原有显式查询一次 + 首次自动选择一次，不再每标签一次。回归记录 20 次顺序自动选择仅 1 次 discovery，并由正式 Core 验证顺序 10 标签、恢复 spawn 选择、Pi/Node 设置失效、入口移除及失败保存；这些是临时文件/可控 finder 测试，不运行用户登录配置，也不把调用数当真实 shell 耗时 benchmark。P3 独立门禁完成后，用户明确授权 amend 原 A 包实现提交；不含 B/C、合 main、推送或发布授权，独立新报告保持原时点。

## 验证入口与层次

- `test:agent-a-review`：真实 API/manager/bootstrap/catalog + 临时文件，16 项（命令规则、11 类写后 caller 丢失、写前拒绝、accepted close、pins、双窗口标准通知）；写效果为 synthetic 计数，不冒充 Pi。
- `test:agent-store`：增加初始 remote 查询/push 竞态、controller 一次恢复、read-only/no-open、迟到 phase、匹配 durable ref 的 3 MiB rename metadata 不克隆/不改快照；原 50 metadata delta clone=0 正向控制保留。
- `test:agent-catalog`：增加无 unsolicited name event 的 managed/history rename、目录 alias/realpath identity 与同 binding 复用。
- `test:application-core`：A→B→A revision 与失败保存不撤销 selection。
- `test:agent-gui`：三态本地化；`test:agent-gui-smoke`：正式 preload/实际 Electron/PTy，并增加 opaque 命令与 AgentApp 自建 remote store 的角色/断线/重连/晋升。remote-info 为 fixture 模拟，不代表 B 的 Noise/v3 授权。
- `test:agent-a` 现在固定 **13 个命令**，包含原 36 命令基线和本轮 review suite，须有源码/日志与 GUI completion 哈希关联。
- Pi 1.7/当前选择的零模型 ownership/public-management 矩阵另复验 live/history rename 后活动投影的正确性；仍不代表外部模型质量、实际包/跨平台或 M3 用户验收。

最终通过/失败以新 `.pi/verification/m3-a/`、`agent-gui/`、`pi-context-ownership/` 报告为准。本轮按用户后续明确授权 amend 原 A 包 commit，保留计划提交与单一 A 包实现提交；后续评审、B/C 或提交操作不自动获得授权。
