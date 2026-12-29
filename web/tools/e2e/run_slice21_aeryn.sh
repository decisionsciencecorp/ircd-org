#!/bin/bash
# Run slice 21 e2e + visual checks on newdev-aeryn. Otto invokes this over SSH after rsync.
# Does not deploy. Does not print secrets.
set -euo pipefail

IRCD_BIN="${IRCD_BIN:-/home/rizzn/src/ircd/target/debug/ircd}"
HIST_BIN="${HIST_BIN:-/home/rizzn/src/ircd-org/sidecar/target/debug/ircd-history}"
ORG="${ORG:-/home/rizzn/src/ircd-org}"
SHOTS="${SHOTS:-/tmp/slice21-e2e-shots}"
PIXEL="${PIXEL:-/home/rizzn/.otto-portable/tools/visual-audit/pixel_check.py}"

echo "[slice21] host=$(hostname) date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "[slice21] node tests + coverage"
(cd "$ORG/web" && node --test --test-concurrency=1 tests/*.test.mjs)
(cd "$ORG/web" && node tools/coverage.mjs)

echo "[slice21] sidecar rebuild (debug)"
. "$HOME/.cargo/env"
(cd "$ORG/sidecar" && cargo test && cargo build)
test -x "$HIST_BIN"
test -x "$IRCD_BIN"

echo "[slice21] named e2e"
rm -rf "$SHOTS"
mkdir -p "$SHOTS"
(cd "$ORG/web" && IRCD_BIN="$IRCD_BIN" IRCD_HISTORY_BIN="$HIST_BIN" \
  /home/rizzn/.venv-playwright/bin/python tools/e2e/slice21_e2e.py --shots "$SHOTS")

if [ -f "$PIXEL" ]; then
  echo "[slice21] pixel_check"
  python3 "$PIXEL" "$SHOTS"/slice21-*.png
else
  echo "[slice21] pixel_check.py not at $PIXEL"
  exit 1
fi

echo "[slice21] shots:"
ls -l "$SHOTS"
echo "[slice21] DONE"
