#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <tag> [--notes-file <path> | --notes <text>] [--build-only]" >&2
  exit 1
fi

TAG="$1"
shift

NOTES_ARG=()
BUILD_ONLY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --notes-file)
      NOTES_ARG=(--notes-file "$2")
      shift 2
      ;;
    --notes)
      NOTES_ARG=(--notes "$2")
      shift 2
      ;;
    --build-only)
      BUILD_ONLY=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

export JAVA_HOME="${JAVA_HOME:-/Users/lzw/.gemini/antigravity/scratch/android-toolchain/jdk17/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-/Users/lzw/.gemini/antigravity/scratch/android-toolchain/sdk}"
GH_BIN="${GH_BIN:-/Users/lzw/.gemini/antigravity/scratch/android-toolchain/bin/gh}"
APKSIGNER="${APKSIGNER:-$ANDROID_HOME/build-tools/36.0.0/apksigner}"
EXPECTED_CERT_SHA256="70d0fa74587eedc34e421c99bf4beddc09abb2814d5554ed8f65259fcd2d1d0b"
GH_REPO="xukai1567-stack/learnharness-Android"
SIGNING_ENV="${SIGNING_ENV:-/Users/lzw/.gemini/antigravity/scratch/android-signing/signing-env.sh}"

if [ ! -f "$SIGNING_ENV" ]; then
  echo "Missing signing env: $SIGNING_ENV" >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$SIGNING_ENV"

echo "==> Building Next.js production bundle..."
npm run build
node scripts/build-server.mjs || true

echo "==> Preparing Android runtime assets..."
python3 android/prepare.py --reuse-native

echo "==> Running Gradle unit tests, release build, and lint..."
(
  cd android
  ./gradlew --offline testDebugUnitTest assembleRelease lintRelease
)

APK_OUT="LearnHarness-${TAG}-arm64-release.apk"
cp android/app/build/outputs/apk/release/app-release.apk "$APK_OUT"

echo "==> Verifying APK structure and signing certificate..."
python3 android/verify_apk.py --application-id ai.learnharness.android "$APK_OUT"
CERT_INFO="$("$APKSIGNER" verify --print-certs "$APK_OUT")"
echo "$CERT_INFO"
if ! echo "$CERT_INFO" | grep -q "$EXPECTED_CERT_SHA256"; then
  echo "ERROR: APK certificate SHA-256 does not match $EXPECTED_CERT_SHA256" >&2
  exit 1
fi

if [ "$BUILD_ONLY" -eq 1 ]; then
  echo "==> --build-only set; skipping GitHub Release upload. APK: $APK_OUT"
  exit 0
fi

if [ ! -x "$GH_BIN" ]; then
  echo "Missing gh binary: $GH_BIN" >&2
  exit 1
fi

echo "==> Publishing $TAG to $GH_REPO..."
if "$GH_BIN" release view "$TAG" -R "$GH_REPO" >/dev/null 2>&1; then
  "$GH_BIN" release upload "$TAG" "$APK_OUT" -R "$GH_REPO" --clobber
else
  if [ "${#NOTES_ARG[@]}" -eq 0 ]; then
    NOTES_ARG=(--generate-notes)
  fi
  "$GH_BIN" release create "$TAG" "$APK_OUT" -R "$GH_REPO" --title "$TAG" "${NOTES_ARG[@]}"
fi
