#!/usr/bin/env bash
set -euo pipefail
TARGET_DIR="${HOME}/.gemini/config/plugins/quota-auto-resume"
if [[ -d "${TARGET_DIR}" ]]; then
  rm -rf "${TARGET_DIR}"
  echo "Removed plugin directory: ${TARGET_DIR}"
else
  echo "Plugin directory not found: ${TARGET_DIR}"
fi
echo "Note: saved state under ~/.gemini/antigravity/plugin_data/quota-auto-resume was preserved."
