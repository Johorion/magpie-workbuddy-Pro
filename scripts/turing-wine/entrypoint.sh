#!/usr/bin/env bash
set -euo pipefail
export HOME="${HOME:-/data}"
SHIM_DIR="${WORKBUDDY_TURING_SHIM_DIR:-$HOME/.local/share/magpie-workbuddy-turing-shim}"
export WORKBUDDY_TURING_SHIM_DIR="$SHIM_DIR"
export WINEPREFIX="$SHIM_DIR/.wineprefix"
export WINEDEBUG="${WINEDEBUG:--all}"
mkdir -p "$SHIM_DIR"

if [ ! -f "$SHIM_DIR/win-sdk/native/turing-sdk/build/Release/turing_sdk.node" ]; then
  if [ -d /opt/workbuddy-turing/seed/win-sdk/native/turing-sdk ]; then
    echo "[entrypoint] seeding win-sdk into $SHIM_DIR/win-sdk/native/turing-sdk"
    mkdir -p "$SHIM_DIR/win-sdk/native"
    cp -R /opt/workbuddy-turing/seed/win-sdk/native/turing-sdk "$SHIM_DIR/win-sdk/native/"
  fi
fi

# Wine prefix init is slow on first boot; do it here once and persist in /data.
if [ ! -d "$WINEPREFIX/drive_c" ]; then
  echo "[entrypoint] initializing wine prefix at $WINEPREFIX"
  rm -rf "$WINEPREFIX"
  /usr/lib/wine/wine64 wineboot --init >/tmp/wineboot.log 2>&1 || true
  /usr/lib/wine/wineserver -w >/dev/null 2>&1 || true
  echo "[entrypoint] wineboot: $(tail -2 /tmp/wineboot.log 2>/dev/null | tr '\n' ' ')"
fi

# Node.js 22 refuses to run when Wine reports Windows 7; report Windows 10.
if [ ! -f "$SHIM_DIR/.win10-set" ]; then
  /usr/lib/wine/wine64 reg add 'HKCU\Software\Wine' /v Version /d win10 /f >/dev/null 2>&1 || true
  /usr/lib/wine/wineserver -w >/dev/null 2>&1 || true
  echo "[entrypoint] windows version set to win10 (user.reg: $(grep -c win10 "$WINEPREFIX/user.reg" 2>/dev/null || echo 0))"
  touch "$SHIM_DIR/.win10-set"
fi

if [ ! -f "$SHIM_DIR/runner.json" ]; then
  echo "[entrypoint] running setup-shim.sh (probe)"
  bash /opt/workbuddy-turing/scripts/setup-shim.sh
fi
echo "[entrypoint] shim ready: $(ls -1 "$SHIM_DIR" | tr '\n' ' ')"
exec node /opt/workbuddy-turing/server.mjs