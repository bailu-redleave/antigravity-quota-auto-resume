# Antigravity Quota Auto-Resume

[中文文档](./README.md)

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0284c7.svg)](#quick-install)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

A zero-dependency plugin for **Google Antigravity App** that monitors both your **5-hour (`5h`)** and **weekly (`weekly`)** quota windows and automatically resumes selected long-running interactive conversations once quota recovers—consuming **zero tokens** while waiting.

![Preview](./docs/preview.svg)

## Features

- **Desktop Floating Orb (Windows) + Built-in Side Panel (Win / macOS / Linux)**:
  - Native Windows WPF transparent always-on-top orb with a live circular progress arc, drag-to-move position persistence, and right-click quick actions.
  - Matching Antigravity Aux Pane UI (`sidecar://quota-auto-resume/watcher/`) on all platforms.
- **Explicit Opt-in ("＋ Add Conversation")**:
  - Pick exact conversations from your live Antigravity conversation list—only conversations you add will be monitored or auto-resumed.
- **Strict Dual-Window (`5h` + `weekly`) Verification**:
  - Resumes only when **both** `5h >= min5hPct` (default `20%`) and `weekly >= minWeeklyPct` (default `5%`).
  - Prevents wasted wake-ups when `5h` resets while `weekly` is still exhausted.
  - Maps models automatically to their quota pool (`Gemini Models`, `Claude and GPT models`, or `all`).
- **Direct Cross-Conversation Resume**:
  - Wakes any regular interactive conversation in place via `agentapi send-message --as-user` (preserving full context), with automatic fallback to `agentapi send-message`.
- **Three-Layer Interruption Capture & Loop Safeguards**:
  - `PreInvocation` hook gracefully pauses before hitting 0%, `Stop` hook catches `429 / RESOURCE_EXHAUSTED` (while respecting `USER_CANCELED`), and the background Sidecar catches idle exhausted conversations as fallback.
  - Includes cooldown protection (180s default), max resume cap (10 default), and `RUN_STATE_IDLE` verification.

## Quick Install

Requires **Google Antigravity App** (desktop) and **Node.js 20+**. Zero npm dependencies.

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/bailu-redleave/antigravity-quota-auto-resume/main/install.ps1 | iex
```

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/bailu-redleave/antigravity-quota-auto-resume/main/install.sh | bash
```

Antigravity App discovers the plugin automatically within ~10 seconds (or restart the app).

## Tests

```bash
node tests/quota-auto-resume.test.mjs
```

## License

[MIT](./LICENSE)
