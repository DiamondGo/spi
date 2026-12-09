# M3 B：v3 授权、连接作用域与事件链准备

用户已评审通过 A 包 `a4aa901` 并要求下一步；本轮完成实施计划第 5–6 步的 prepared 模块/隔离宿主接线。**不是 C 的生产切换，也不是 M3 验收。** B 独立联合门禁完成后，用户明确授权将 B 包独立提交；不 amend 已通过评审的 A 包，不含 C 激活、M3 验收、合 main、推送或发布授权。真实 HOME/Pi/current/配置/配对不变。A/M2 原报告保持原时点。

## 装配边界

- `hostProtocol.ts` / `clientProtocol.ts` 是代码注入的 composition port，复用既有 RemoteHostService/RemoteClientService、Noise、配对身份、持久化、RPC 与重连生命周期，没有第二个配对文件/设备 authority。未传 port 的当前正式 Core 仍仅 v2；生产不导入 `agentRemoteWorkspace` / `agentClientProtocol` 工厂，没有设置/环境/fixture 开关或 v3→v2 fallback。
- `createAgentRemoteWorkspace` 把同一 A 包 Agent API、bootstrap/catalog/state、Manager、TerminalManager 和 v3 连接起来；`createAgentRemoteClient` 要求 A 的 prepared pairing persistence。正式 renderer/new-state/remote-window 代理切换只在 C 进行，不让旧 App 双写或接半套 v3。

## 调用、身份与最终边界

- `agentProtocol.ts` 显式审查 38 个 Agent 方法的 read/control 与输入/回执 codec；checkHealth、execution consent、acknowledge、所有终端操作是 control。辅助 `app:home`、`fs:list-dirs`、`fs:list-files` 只读所连 host，沿用字符串目录数组与 `{name,isDir}` 文件补全 DTO。unknown、旧 session/history path/terminal、launcher 路径/设置/更新/配对/agent-state 不会被前缀或 registry 默认 remote:true 放开。
- v3 hello 严格不兼容 v2，服务端生成 connectionId/单调 roleVersion，单连接只完成一次 hello，bye 后不能重新占 FIFO control。复用已有 Noise key/配对，拒绝版本不抹配对，不回退。hello 前无调用、事件或兴趣。
- connection owner 管订阅/每次调用，device owner 只管身份和 PTY grace。known scope 只来自 host 的 list/open/recover/binding；内容需要显式 subscribe（上限256），known 本身不发消息。viewer 可以 list/read/attach 已开的标准 binding，不能 open 历史/恢复目录或启动 writer。
- 单次 lease 捕获当前连接/角色版本/权限，并与 A 的 AgentOperationLease 组合。请求、跨 await 后、原生 RPC/stdin/语义写和最终回执都重验；后台共享 snapshot、接受的恢复/Stop 清理、Outbox drain 不继承原提交连接。host 当前 UI 需要 active target + 真正建立的 control interest，不是设备数量；资格变化通知供既有 native UI-loss/暂停流程使用。
- RPC 的 RpcReply 在加密 sender 队首惰性重算回执，正文的每个实际帧仍重验原角色/target lease（只有受控 code-only 拒绝可仅凭当前 ready/paired 发出）；控制写已完成但资格丢失返回 delivery-uncertain，读正文不发。client 已发控制请求的异常/损坏回执也是 delivery-uncertain，未发的本地拒绝无副作用。断线失败一次，不重放写/open，重连使用新 connectionId 并留给 store 显式只读 resync。
- SecureChannel 接受最终 send lease，在队首及每个实际 AEAD/frame 写之前检查。未发送消息直接丢弃；已开始的多帧消息失权则关闭连接，不能跳过尾帧后继续发破损流。已在合法检查后交给 OS 的帧不能撤回，不宣称网络撤回。

## 终端与事件

- A 的同一个终端槽固定 session/generation + window/deviceOwner；当前 attachment 另绑 caller connection/token。remote 角色下降/断线同步 detach、换 token、暂停 stream，保留 bounded PTY/history/grace，不给同设备 viewer 或新 controller 自动输出。新 controller 只能显式 attach 取得新 token/快照；旧输入/ACK/close 不能命中新代 PTY。
- terminal data/exit/error 仅通过当前 control connection 的 owner-only 发送与服务端 attachment lease；广播或旧 terminal payload 不进入 v3。自然/关闭/恢复 exit 可以携已授权旧 attachment 的终态，但仍最终检查连接/角色版本，普通数据还需当前槽/active target。
- 恢复成功/失败都在已接受的恢复开始关闭旧 PTY，不重绑到 replacement。terminal 的长期 IO 与 exit 投递显式 host-background，避免继承已经结束的恢复/提交调用租约；本地窗口关闭仍立即 owned-process cleanup。
- REMOTE_EVENT_POLICY 只列 agent:event、独立 agent:binding-replaced、catalog/pins metadata、terminal:event。所有 broadcast/owner emit/outbox/最终加密写都重验 paired/ready/兴趣或 attachment；client 同 codec 是第二防线。只记有限类别计数，不记录 payload/回答。

## 单槽顺序与代际屏障

- AgentPeerOutbox 每 `(sessionId,generation)` 一个 pending progress 槽，仅相邻同 owner/tool 累计 running 快照可由共享 coalesceProgress 合并。不同工具、文本/metadata/companion/交互/终态先 flush，不是 per-tool map；A→B→A 不隔项合并。
- Manager 新增同步 before-binding-replaced 通知：新快照已备好但 projection 未公开时，为每个合法 old-interest 保留退役 lease 并 flush 旧尾流；随后同一同步临界段换 projection，独立 replaced 屏障入同一 sender，清旧兴趣，新内容只能重新 subscribe→snapshot。回执返回已提交新 binding。旧代 close 也先 flush/终态，再清兴趣。
- 退订/撤销/断开/失权只 discard。替换后旧代已不在 known map，但 unsubscribe 仍可撤本连接该代 retiring lease；不碰新代或其它连接。已撤权 peer 不因保留屏障 lease 获得内容。
- 每 peer 最多256 pending target，pending 累计16MiB，传输队列64MiB，慢 peer 断开/只读 resync，不累积 transcript 或重放动作。终端沿自身 ACK/backpressure，不进工具进度槽。

## 验证与证据层次

入口：`npm run test:agent-v3`、`SPI_XVFB_BINARY=... npm run test:agent-b`。B runner 关联完整 A13/旧基线36（含 v2/原生安全/类型/隐私/正式 preload fixture GUI/真实 PTY）与新增 v3 完成报告、源码与日志 hash。真实 Pi1.7/当前 native56/零模型矩阵另关联，不能从 fixture 网络测试推导真实 native-Pi v3 GUI 通过。

新增22组：完整方法/codec 默认拒绝；单槽工具/companion/关闭/退订；有界慢 peer；hello/版本与配对保留；raw RPC unknown/one-way 零 handler；known vs interest/viewer 无 writer；同设备连接兴趣/终端零串流；恢复屏障；真实 peer 双工具/标准 replica/快照一致；替换后退订丢旧屏障；恢复成功与失败旧 PTY；真实 host Outbox 在原 caller 消失后按当前 UI 交付/暂停；跨 await 失权无模型选择写；sender 队首旧角色的3MiB正文零泄漏/写回执不确定；RPC 大正文与普通加密消息的多帧中途失权；撤设备所有 peer/待发字节；catalog/pins 严格 metadata；live UI 资格；损坏回执不重试；prepared client 断线无写/open replay、host 绑定和 v2 拒绝不删配对。

网络用真实 Noise/127.0.0.1 TCP 与实际 HostService/prepared workspace/API/manager/TerminalManager，只有后端与 PTY spawn 是 fixture。角色 epoch 回滚反例使用受控 host 角色版本变更；真实失权另用 bye/FIFO、撤销和断线验证。最终队列反例可控阻塞 sender，断言服务端 bytesSent，而不是只看 client 过滤。合成错误/缺父 block 的早期测试修订记录保留，不放宽安全断言。

仍待 C：正式统一 App/main/preload/window proxy/new state/v3 一体化激活、native-Pi 双 Electron v3 GUI、原始 M2 探针/分发回归与 M3 联合验收。Linux fixture/loopback 不代表真实 Dev Tunnels/外部模型、Windows/macOS 实机、安装/升级/签名/发布或用户 M3 接受。`bPrepared=true` 不等于 `m3Ready=true`。
