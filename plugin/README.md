# Quota Auto-Resume (配额双窗口自动续跑插件)

专为 Antigravity App 设计的长任务自动续跑插件：同时监控 **5 小时动态窗口 (`5h`)** 与 **每周总额度 (`weekly`)**，在托管的长任务因配额触底挂起或报错中断后，后台零 Token 消耗盯盘，待**双窗口均达到设定阈值**且目标会话处于空闲 (`RUN_STATE_IDLE`) 时，自动向**任意普通交互对话**发送续跑指令继续执行。

## 核心能力

- **双窗口联合校验 (`5h` + `weekly`)**：
  - 必须同时满足 `5h >= min5hPct` 且 `weekly >= minWeeklyPct` 才会触发自动续跑。
  - 若 5h 已恢复但周额度不足，自动阻塞并显示周额度预计重置时间，杜绝空转。
- **支持任意普通交互对话**：
  - 优先使用 Sidecar 专属 `agentapi send-message --as-user` 以用户身份续跑原对话（保留上下文与原模型），若被策略限制则自动回退 `agentapi send-message` 异步消息唤醒。
- **三层中断捕获**：
  1. `PreInvocation` Hook：在 5h 或 weekly 触及安全底线（默认 `2%` / `1%`）前优雅挂起。
  2. `Stop` Hook：捕获配额报错中断（`ERROR` / `429` / `RESOURCE_EXHAUSTED`）；手动停止（`USER_CANCELED`）自动暂停不误续跑。
  3. Sidecar 巡检兜底：若托管会话已空闲且双窗口触底，自动切入等待恢复队列。
- **零消耗监控 + 侧边栏控制面板**：
  - 直接通过本地 Language Server RPC 读取配额与会话状态，等待期间不消耗任何模型额度。
  - 提供 Aux Pane 侧边栏 UI，一键托管当前对话或历史普通交互对话、编辑阈值与续跑提示词、查看日志。

## 使用方法

1. 在对话中直接说：「给当前长任务开启配额自动续跑」或点击侧边栏面板 `[Quota Auto-Resume](sidecar://quota-auto-resume/watcher/)`。
2. 如需无人值守过夜，建议开启 Antigravity App 的 **Settings > General > Prevent sleep**，并确保长任务所需命令/目录权限已放行。
3. 长任务全部完成后，在面板点击「标记完成」或在对话中说「关闭自动续跑」即可停止监控。
