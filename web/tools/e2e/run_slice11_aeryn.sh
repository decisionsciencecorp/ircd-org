#!/bin/bash
# Run slice 11 gates on newdev-aeryn. Otto invokes this over SSH after rsync.
# Does not deploy. Does not print secrets.
set -euo pipefail

IRCD_BIN="${IRCD_BIN:-/home/rizzn/src/ircd/target/debug/ircd}"
HIST_BIN="${HIST_BIN:-/home/rizzn/src/ircd-org/sidecar/target/debug/ircd-history}"
ORG="${ORG:-/home/rizzn/src/ircd-org}"
SHOTS="${SHOTS:-/tmp/slice11-e2e-shots}"
PIXEL="${PIXEL:-/home/rizzn/.otto-portable/tools/visual-audit/pixel_check.py}"

echo "[slice11] host=$(hostname) date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "[slice11] node tests + coverage"
(cd "$ORG/web" && node --test tests/*.test.mjs)
(cd "$ORG/web" && node tools/coverage.mjs)

echo "[slice11] sidecar rebuild (debug) + tests"
. "$HOME/.cargo/env"
(cd "$ORG/sidecar" && cargo test --lib)
(cd "$ORG/sidecar" && cargo test --test features_e2e -- group_dms_over_http_survive_restart)
(cd "$ORG/sidecar" && cargo build)

echo "[slice11] named e2e"
rm -rf "$SHOTS"
mkdir -p "$SHOTS"
(cd "$ORG/web" && IRCD_BIN="$IRCD_BIN" IRCD_HISTORY_BIN="$HIST_BIN" \
  /home/rizzn/.venv-playwright/bin/python tools/e2e/slice11_e2e.py --shots "$SHOTS")

if [ -f "$PIXEL" ]; then
  echo "[slice11] pixel_check"
  python3 "$PIXEL" "$SHOTS"/slice11-*.png
else
  echo "[slice11] pixel_check.py not at $PIXEL"
  exit 1
fi

echo "[slice11] shots:"
ls -l "$SHOTS"
echo "[slice11] DONE"
