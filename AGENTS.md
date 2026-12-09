# AGENTS.md

本文件给在此目录下工作的 agent（包括较小的本地模型）看。规则都很短，请逐条遵守。

## 搜索与排查：不要在同一个假设上原地打转

1. **搜索结果为空，说明"这个范围里没有"，不是"命令写得不对"。**
   `grep` 输出为空或 `0`，先怀疑搜索范围，不要去改 `head`、`wc`、`-l`、`2>/dev/null`
   这类参数后重试。
2. **同一个关键词连续 2 次无结果，必须扩大范围或换假设**，不允许只改写法再搜一遍。
   扩大范围的顺序：
   - 先搜整个仓库（排除 `.git`）；
   - 再搜依赖：`node_modules`，尤其是 `@earendil-works/pi-coding-agent`；
   - 再搜 pi 的安装目录
     `~/.pi/agent/install/releases/<版本>/node_modules/@earendil-works/pi-coding-agent/`
     （当前版本号见 `~/.pi/agent/install/current-version`；事件类型在
     `dist/core/agent-session.d.ts`，RPC 输出在 `dist/modes/rpc/rpc-mode.js`。
     `entry_appended`、`customType` 这类事件和记录类型是 **pi 本身**定义的，不在本仓库 `src/` 里）；
   - 再搜用户目录 `~/.pi/agent/`（扩展、配置）。
3. **同一件事尝试 3 次仍没有进展，停下来。** 向用户说明：查了哪里、得到什么、
   现在的猜测是什么，然后问用户，不要继续重复。
4. **被 `[loop-breaker]` 拦截后，不要微调后再发。** 拦截说明这个方向已经走不通，
   应该换一个方向（换范围、换工具、换假设），或者直接问用户。
5. 每次工具返回结果后，先用一句话写下结论（"这次说明了什么"），再决定下一步。
   不要连续多轮只重复"继续调查"。

## 本项目的结构边界

- sPi 是 pi 的图形界面。pi 自己通过 RPC 把事件发给 sPi，**事件类型由 pi 定义**，
  sPi 只负责接收和渲染。排查"某个事件/记录从哪来"时，先判断它是 pi 发的还是
  sPi 生成的。
- 分层（由下到上）：
  - pi 进程与 JSONL 读取：`src/main/agents/backends/pi/runtime.ts`；会话生命周期、
    队列、文件所有权：`src/main/pi/piManager.ts`；Pi 适配器：`src/main/agents/backends/pi/`。
  - **pi 事件 → 标准事件的转换在 `src/main/agents/backends/pi/projection.ts`**。
    渲染进程看不到 pi 的原生事件。
  - 与后端无关的编排：`src/main/agents/`（`agentManager.ts` 等）；标准类型：`src/shared/agent/`。
  - 渲染进程：`src/renderer/src/agentStore.ts` 和 `src/renderer/src/components/agent/`；
    远程 v3：`src/main/remote/`。
- 未识别的 pi 事件不会显示原始 JSON，而是在 `projection.ts` 末尾变成诊断（`pi-unknown-event`），
  界面上显示"收到后端诊断通知：未支持事件。"（每种诊断每个会话只提示一次）。
  看到这条提示，通常是 `projection.ts` 缺少对该事件类型的处理。
- 测试：`npm run test:agent`（CI 会跑）；`npm run build` 后再跑 `npm run test:agent-built`；
  需要本机装有 pi 的：`test:pi-backend-native`、`test:pi-context-ownership`。
- `docs/history/` 是 M3/M4 的过程记录，不代表当前实现。

## 工作方式

- 用户只要求"看看"或"问为什么"时，只读、只分析，不改代码、不提交、不发布。
- 提交、推送、发布（GitHub / npm）都需要用户明确要求。
