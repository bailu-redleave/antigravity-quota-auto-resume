---
name: quota-auto-resume
description: 管理长任务的 5 小时与每周双窗口配额自动续跑：开启/关闭当前或指定普通交互对话的长期监控、直接排队等待双窗口恢复、查看实时配额与监控队列，或打开 Quota Auto-Resume 侧边栏面板与桌面悬浮球。
---

# Quota Auto-Resume（配额双窗口自动续跑）

当用户希望给长任务添加/移除长期监控、调整 `5h` / `weekly` 双窗口恢复阈值、查看监控队列，或打开控制面板与桌面悬浮球时使用本技能。

## 1. 打开侧边栏控制面板（推荐）

当插件已启用且 Sidecar 正在运行时，在回复中提供一键入口：

`[Quota Auto-Resume](sidecar://quota-auto-resume/watcher/)`

在面板或 Windows 桌面悬浮球中，用户可直接点击 **「＋ 添加需要长期监控的对话」** 勾选任意普通交互对话。

## 2. 命令行操作（通过 `run_command` 调用）

脚本会自动读取 `ANTIGRAVITY_CONVERSATION_ID`、`ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 与 `ANTIGRAVITY_APP_DATA_DIR`。

- **Windows (PowerShell)**:
  - 添加当前对话到长期监控：
    ```powershell
    node "$env:USERPROFILE\.gemini\config\plugins\quota-auto-resume\scripts\manage.mjs" arm --min-5h 20 --min-weekly 5
    ```
  - 将已中断的空闲对话直接排队等双窗口恢复：
    ```powershell
    node "$env:USERPROFILE\.gemini\config\plugins\quota-auto-resume\scripts\manage.mjs" wait --min-5h 20 --min-weekly 5
    ```
  - 查看实时配额与监控列表：`node "$env:USERPROFILE\.gemini\config\plugins\quota-auto-resume\scripts\manage.mjs" status`
  - 任务完成关闭监控：`node "$env:USERPROFILE\.gemini\config\plugins\quota-auto-resume\scripts\manage.mjs" complete`
  - 暂停 / 移除：`pause` / `remove`

- **macOS / Linux**:
  将路径替换为 `"$HOME/.gemini/config/plugins/quota-auto-resume/scripts/manage.mjs"` 即可，所有参数完全一致。

常用可选参数：`--conversation <id>`、`--group <auto|"Gemini Models"|"Claude and GPT models"|all>`、`--min-5h <百分比>`、`--min-weekly <百分比>`、`--pause-5h <百分比>`、`--pause-weekly <百分比>`、`--max-resumes <次数>`、`--cooldown <秒>`、`--resume-model <model>`、`--prompt "<续跑指令>"`。

## 3. 工作机制提醒

- 后台 Sidecar 会**同时校验 `5h` 与 `weekly` 两个窗口**，且只有当目标对话空闲（`RUN_STATE_IDLE`）时才调用 `agentapi send-message --as-user` 唤醒原对话。
- 长任务全部完成后，建议主动调用 `manage.mjs complete` 或在悬浮球中点击「移除/暂停」，避免后续再被唤醒。
