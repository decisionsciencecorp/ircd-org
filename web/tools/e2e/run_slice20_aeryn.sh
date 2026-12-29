#!/bin/bash
# Run slice 20 e2e + visual checks on newdev-aeryn. Otto invokes this over SSH after rsync.
# Does not deploy. Does not print secrets.
set -euo pipefail

IRCD_BIN="${IRCD_BIN:-/home/rizzn/src/ircd/target/debug/ircd}"
HIST_BIN="${HIST_BIN:-/home/rizzn/src/ircd-org/sidecar/target/debug/ircd-history}"
ORG="${ORG:-/home/rizzn/src/ircd-org}"
SHOTS="${SHOTS:-/tmp/slice20-e2e-shots}"
PIXEL="${PIXEL:-/home/rizzn/.otto-portable/tools/visual-audit/pixel_check.py}"

echo "[slice20] host=$(hostname) date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "[slice20] node tests + coverage"
(cd "$ORG/web" && node --test tests/*.test.mjs)
(cd "$ORG/web" && node tools/coverage.mjs)

echo "[slice20] sidecar rebuild (debug)"
. "$HOME/.cargo/env"
(cd "$ORG/sidecar" && cargo build)
test -x "$HIST_BIN"
test -x "$IRCD_BIN"
# The ircd must offer draft/multiline (the slice 20 ircd card).
if ! grep -aq "draft/multiline" "$IRCD_BIN"; then
  echo "[slice20] $IRCD_BIN does not know draft/multiline; rebuild ircd first"
  exit 1
fi

echo "[slice20] named e2e"
rm -rf "$SHOTS"
mkdir -p "$SHOTS"
(cd "$ORG/web" && IRCD_BIN="$IRCD_BIN" IRCD_HISTORY_BIN="$HIST_BIN" \
  /home/rizzn/.venv-playwright/bin/python tools/e2e/slice20_e2e.py --shots "$SHOTS")

if [ -f "$PIXEL" ]; then
  echo "[slice20] pixel_check"
  python3 "$PIXEL" "$SHOTS"/slice20-*.png
else
  echo "[slice20] pixel_check.py not at $PIXEL"
  exit 1
fi

echo "[slice20] shots:"
ls -l "$SHOTS"
echo "[slice20] DONE"
