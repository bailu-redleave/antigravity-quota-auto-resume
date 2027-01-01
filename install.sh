#!/usr/bin/env bash
set -euo pipefail

REPO="bailu-redleave/antigravity-quota-auto-resume"
TARGET_DIR="${HOME}/.gemini/config/plugins/quota-auto-resume"

echo "Installing Antigravity Quota Auto-Resume plugin..."

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
TMP_DIR=""
cleanup() {
  if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
    rm -rf "${TMP_DIR}"
  fi
}
trap cleanup EXIT

if [[ -n "${SCRIPT_DIR}" && -f "${SCRIPT_DIR}/plugin/plugin.json" ]]; then
  SRC_PLUGIN="${SCRIPT_DIR}/plugin"
  echo "Using local plugin source: ${SRC_PLUGIN}"
else
  TMP_DIR="$(mktemp -d)"
  TAR_URL="https://github.com/${REPO}/archive/refs/heads/main.tar.gz"
  echo "Downloading ${TAR_URL}..."
  curl -fsSL "${TAR_URL}" | tar -xz -C "${TMP_DIR}"
  SRC_PLUGIN="$(find "${TMP_DIR}" -maxdepth 2 -type d -name plugin | head -n 1)"
fi

if [[ ! -f "${SRC_PLUGIN}/plugin.json" ]]; then
  echo "Error: plugin.json not found in ${SRC_PLUGIN}" >&2
  exit 1
fi

mkdir -p "$(dirname "${TARGET_DIR}")"
rm -rf "${TARGET_DIR}"
cp -R "${SRC_PLUGIN}" "${TARGET_DIR}"

echo ""
echo "Installed successfully to: ${TARGET_DIR}"
echo "Antigravity App will discover the plugin automatically within ~10 seconds (or restart Antigravity App)."
echo "Open the side panel inside Antigravity: sidecar://quota-auto-resume/watcher/"
