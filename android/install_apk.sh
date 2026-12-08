#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ADB="${ADB:-$(command -v adb || echo /Users/lzw/.gemini/antigravity/scratch/android-toolchain/sdk/platform-tools/adb)}"
APK="${1:-$ROOT/android/app/build/outputs/apk/debug/app-debug.apk}"

if [ ! -f "$APK" ]; then
    echo "APK not found: $APK" >&2
    exit 1
fi

echo "Checking connected Android devices..."
"$ADB" devices -l

echo "Installing $APK ..."
"$ADB" install -r "$APK"

echo "Launching LearnHarness..."
"$ADB" shell am start -n ai.learnharness.android/.MainActivity
echo "Done! To view runtime logs: $ADB logcat -s LearnHarness"
