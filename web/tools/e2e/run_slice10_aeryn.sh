#!/bin/bash
# Run slice 10 gates on newdev-aeryn. Otto invokes this over SSH after rsync.
# Does not deploy. Does not print secrets.
set -euo pipefail

IRCD_BIN="${IRCD_BIN:-/home/rizzn/src/ircd/target/release/ircd}"
HIST_BIN="${HIST_BIN:-/home/rizzn/src/ircd-org/sidecar/target/release/ircd-history}"
ORG="${ORG:-/home/rizzn/src/ircd-org}"
SHOTS="${SHOTS:-/tmp/slice10-e2e-shots}"
PIXEL="${PIXEL:-/home/rizzn/.otto-portable/tools/visual-audit/pixel_check.py}"

echo "[slice10] host=$(hostname) date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "[slice10] node tests + coverage"
(cd "$ORG/web" && node --test tests/*.test.mjs)
(cd "$ORG/web" && node tools/coverage.mjs)

echo "[slice10] sidecar tests + tarpaulin"
(cd "$ORG/sidecar" && cargo test)
(cd "$ORG/sidecar" && cargo tarpaulin --exclude-files 'src/main.rs' --ignore-tests --fail-under 90)

if [ -x "$ORG/android/gradlew" ]; then
  echo "[slice10] android unit tests + debug apk"
  (cd "$ORG/android" && ./gradlew --no-daemon -Dorg.gradle.jvmargs=-Xmx768m :app:testDebugUnitTest :app:assembleDebug)
  echo "[slice10] android test xml"
  python3 - <<'PY'
import glob, xml.etree.ElementTree as ET
fails = tests = 0
for path in glob.glob("/home/rizzn/src/ircd-org/android/app/build/test-results/testDebugUnitTest/TEST-*.xml"):
    root = ET.parse(path).getroot()
    tests += int(root.attrib.get("tests", 0))
    fails += int(root.attrib.get("failures", 0)) + int(root.attrib.get("errors", 0))
    print(path, root.attrib)
print(f"android_jvm tests={tests} failures={fails}")
if fails:
    raise SystemExit(1)
PY
  echo "[slice10] merged manifest queries"
  man=$(find "$ORG/android/app/build" -name AndroidManifest.xml | head -20)
  echo "$man"
  grep -R "unifiedpush\|POST_NOTIFICATIONS\|queries" $man || true
  ls -l "$ORG/android/app/build/outputs/apk/debug/app-debug.apk"
  adb devices || true
else
  echo "[slice10] android/gradlew missing; skip Gradle (wrapper not on farm yet)"
fi

echo "[slice10] named e2e"
rm -rf "$SHOTS"
mkdir -p "$SHOTS"
(cd "$ORG/web" && IRCD_BIN="$IRCD_BIN" IRCD_HISTORY_BIN="$HIST_BIN" python3 tools/e2e/slice10_e2e.py --shots "$SHOTS")

if [ -f "$PIXEL" ]; then
  echo "[slice10] pixel_check"
  python3 "$PIXEL" "$SHOTS"/*.png
else
  echo "[slice10] pixel_check.py not at $PIXEL"
  exit 1
fi

echo "[slice10] shots:"
ls -l "$SHOTS"
echo "[slice10] DONE"
