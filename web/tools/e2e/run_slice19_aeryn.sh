#!/bin/bash
# Run slice 19 e2e + visual checks on newdev-aeryn. Otto invokes this over SSH after rsync.
# Does not deploy. Does not print secrets.
set -euo pipefail

IRCD_BIN="${IRCD_BIN:-/home/rizzn/src/ircd/target/debug/ircd}"
HIST_BIN="${HIST_BIN:-/home/rizzn/src/ircd-org/sidecar/target/debug/ircd-history}"
ORG="${ORG:-/home/rizzn/src/ircd-org}"
SHOTS="${SHOTS:-/tmp/slice19-e2e-shots}"
PIXEL="${PIXEL:-/home/rizzn/.otto-portable/tools/visual-audit/pixel_check.py}"

echo "[slice19] host=$(hostname) date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "[slice19] node tests + coverage"
(cd "$ORG/web" && node --test tests/*.test.mjs)
(cd "$ORG/web" && node tools/coverage.mjs)
(cd "$ORG" && node --test android/app/src/test/js/*.test.mjs)

echo "[slice19] sidecar rebuild (debug)"
. "$HOME/.cargo/env"
(cd "$ORG/sidecar" && cargo build)
test -x "$HIST_BIN"
test -x "$IRCD_BIN"

echo "[slice19] named e2e"
rm -rf "$SHOTS"
mkdir -p "$SHOTS"
(cd "$ORG/web" && IRCD_BIN="$IRCD_BIN" IRCD_HISTORY_BIN="$HIST_BIN" \
  /home/rizzn/.venv-playwright/bin/python tools/e2e/slice19_e2e.py --shots "$SHOTS")

if [ -f "$PIXEL" ]; then
  echo "[slice19] pixel_check"
  python3 "$PIXEL" "$SHOTS"/slice19-*.png
else
  echo "[slice19] pixel_check.py not at $PIXEL"
  exit 1
fi

echo "[slice19] shots:"
ls -l "$SHOTS"
echo "[slice19] DONE"
