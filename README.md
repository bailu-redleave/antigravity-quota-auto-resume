# Antigravity Quota Auto-Resume（配额双窗口自动续跑插件）

[English README](./README_EN.md)

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0284c7.svg)](#一键安装)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

为 **Google Antigravity App** 打造的零依赖长任务自动续跑插件。

告别因为 **5 小时动态限额（`5h`）** 被迫手动算时间、设定时任务的麻烦——点一下桌面悬浮球，手动添加你想长期监控的对话；当配额触底或报错中断时自动挂起，后台 **0 Token 消耗** 实时盯盘，待 **`5h` 与 `weekly` 双窗口额度均恢复达标** 后，自动唤醒**原普通交互对话**继续执行。

![Preview](./docs/preview.svg)

---

## 核心特性

- **桌面悬浮球 + 侧边栏双入口**：
  - **Windows**：自带原生 WPF 半透明发光圆形悬浮球（动态圆弧进度环、始终置顶、任意拖拽记位置、右键快捷菜单），点一下即可打开管理卡片。
  - **Windows / macOS / Linux**：同时提供 Antigravity 内置侧边栏面板（`sidecar://quota-auto-resume/watcher/`），全平台可用。
- **由你决定监控哪个对话（「＋ 添加需要长期监控的对话」）**：
  - 点击添加按钮直接浏览所有 Antigravity 普通交互对话（支持关键词搜索、运行中/空闲状态识别）。
  - 只有你手动添加的对话才会被监控，普通日常聊天不会被半夜误唤醒。
- **严格校验 `5h` + `weekly` 双窗口**：
  - 必须同时满足 `5h >= 恢复阈值`（默认 `20%`）**且** `weekly >= 恢复阈值`（默认 `5%`）才会续跑。
  - 如果 5h 已满血但周额度不足，自动阻塞并按更晚的重置时间倒计时，杜绝无效空转。
  - 支持自动识别对话所属模型池（`Gemini Models` / `Claude and GPT models`），也支持指定 `all` 全池达标。
- **直接唤醒任意普通交互对话（保留完整上下文）**：
  - 后台 Sidecar 确认目标对话处于 `RUN_STATE_IDLE` 且未归档后，优先通过 `agentapi send-message --as-user` 以用户身份续跑原对话（自动回退 `agentapi send-message`）。
- **三层中断捕获 + 安全防死循环**：
  1. `PreInvocation` Hook：双窗口任一触及挂起底线（默认 `5h <= 2%` 或 `weekly <= 1%`）前主动优雅暂停，同时自动放行「关闭自动续跑」类指令。
  2. `Stop` Hook：捕获 `429 / RESOURCE_EXHAUSTED / quota` 中断；若检测到 `USER_CANCELED`（你手动点停止），自动暂停监控不误续跑。
  3. Sidecar 兜底巡检：每 30 秒巡检（临近重置点自动提速至 10 秒），捕获空闲且额度触底的托管对话。
  - 内置冷却时间（默认 180 秒）与最大自动续跑次数（默认 10 次）保护。

---

## 一键安装

> **前置要求**：Google Antigravity App（桌面端）与 Node.js 20+（用于 Hooks / CLI；Antigravity Sidecar 自带运行时）。无需 `npm install`，零外部依赖。

### Windows（PowerShell）

```powershell
irm https://raw.githubusercontent.com/bailu-redleave/antigravity-quota-auto-resume/main/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/bailu-redleave/antigravity-quota-auto-resume/main/install.sh | bash
```

### 手动安装

将本仓库中的 `plugin/` 目录整体复制到 `~/.gemini/config/plugins/quota-auto-resume/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\quota-auto-resume\`）。

Antigravity App 会在约 10 秒内自动发现并启动插件（Windows 右下角将自动弹出桌面悬浮球；如未立即看到，重启一次 Antigravity App 即可）。

---

## 3 步上手

1. **打开控制面板**：点击 Windows 屏幕右下角的**悬浮球**（或在 Antigravity 对话中打开 `sidecar://quota-auto-resume/watcher/`）。
2. **添加需要监控的对话**：点击绿色大按钮 **「＋ 添加需要长期监控的对话」**，从列表选中目标对话，按需微调 `5h% / 周%` 阈值与续跑指令（如果该对话现在已经因额度停住，勾上「该对话已因额度停住，等双窗口恢复立即唤醒它」），点 **「✓ 确认添加」**。
3. **安心挂机**：额度耗尽后悬浮球变琥珀色显示 `等恢复`，双窗口恢复达标后自动续跑；任务全部完成后点击「移除」或「暂停」即可。

---

## 无人值守挂机建议

- 保持电脑与 Antigravity App 不休眠（建议开启 **Settings > General > Prevent sleep**）。
- 提前放行长任务所需的目录/命令权限，避免自动续跑后因等待审批而停住。
- Antigravity CLI 目前不运行 Sidecar，本插件仅适用于 **Antigravity App** 桌面端。

---

## 卸载

- **Windows**：运行 [uninstall.ps1](./uninstall.ps1) 或直接删除 `%USERPROFILE%\.gemini\config\plugins\quota-auto-resume`
- **macOS / Linux**：运行 [uninstall.sh](./uninstall.sh) 或直接删除 `~/.gemini/config/plugins/quota-auto-resume`

---

## 本地测试

```bash
node tests/quota-auto-resume.test.mjs
```

## License

[MIT](./LICENSE)
