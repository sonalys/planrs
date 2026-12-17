#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MOBILE_DIR="$ROOT_DIR/mobile"
ANDROID_DIR="$MOBILE_DIR/android"
DIST_DIR="$MOBILE_DIR/dist"
MODE="${1:-debug}"

if [[ -z "${JAVA_HOME:-}" || ! -x "${JAVA_HOME}/bin/java" ]]; then
  if [[ -x "/usr/local/android-studio/jbr/bin/java" ]]; then
    export JAVA_HOME="/usr/local/android-studio/jbr"
  fi
fi

if [[ -n "${JAVA_HOME:-}" && -x "${JAVA_HOME}/bin/java" ]]; then
  export PATH="${JAVA_HOME}/bin:${PATH}"
fi

if [[ -z "${ANDROID_HOME:-}" ]]; then
  for candidate in /mnt/ext4/dev/Android/Sdk "${HOME}/Android/Sdk" /opt/android-sdk; do
    if [[ -d "$candidate" ]]; then
      export ANDROID_HOME="$candidate"
      export ANDROID_SDK_ROOT="$candidate"
      break
    fi
  done
fi

if [[ -z "${ANDROID_HOME:-}" || ! -d "${ANDROID_HOME}" ]]; then
  echo "ANDROID_HOME is not set and no Android SDK directory was found." >&2
  exit 1
fi

if [[ ! -d "$MOBILE_DIR/node_modules/@capacitor/android" ]]; then
  (cd "$MOBILE_DIR" && bun install --frozen-lockfile)
fi

if [[ ! -f "$ANDROID_DIR/app/src/main/assets/public/index.html" || ! -d "$ANDROID_DIR/capacitor-cordova-android-plugins" ]]; then
  (cd "$MOBILE_DIR" && bunx cap sync android)
fi

ANDROID_COMMIT="$(git -C "$ROOT_DIR" log -n 1 -m --first-parent --format=%H -- mobile/ 2>/dev/null || true)"
if [[ -z "$ANDROID_COMMIT" ]]; then
  ANDROID_COMMIT="HEAD"
fi
DEFAULT_VERSION_CODE="$(git -C "$ROOT_DIR" rev-list --count "$ANDROID_COMMIT" 2>/dev/null || echo 1)"
EXACT_TAG="$(git -C "$ROOT_DIR" describe --tags --exact-match 2>/dev/null || true)"
if [[ -n "$EXACT_TAG" ]]; then
  DEFAULT_VERSION_NAME="${EXACT_TAG#v}"
else
  SHORT_SHA="$(git -C "$ROOT_DIR" rev-parse --short=7 "$ANDROID_COMMIT" 2>/dev/null || echo dev)"
  DEFAULT_VERSION_NAME="0.1.0+${DEFAULT_VERSION_CODE}.${SHORT_SHA}"
fi
DEFAULT_VERSION_NAME="$(printf '%s' "$DEFAULT_VERSION_NAME" | sed 's/[^0-9A-Za-z._+-]/-/g')"
VERSION_CODE="${PLANRS_ANDROID_VERSION_CODE:-$DEFAULT_VERSION_CODE}"
VERSION_NAME="${PLANRS_ANDROID_VERSION_NAME:-$DEFAULT_VERSION_NAME}"
MIN_SDK="26"

case "$MODE" in
  test)
    (cd "$ANDROID_DIR" && ./gradlew testDebugUnitTest --no-daemon)
    ;;
  debug|release)
    if [[ "$MODE" == "release" ]]; then
      GRADLE_TASK="assembleRelease"
      APK_SOURCE="$ANDROID_DIR/app/build/outputs/apk/release/app-release.apk"
    else
      GRADLE_TASK="assembleDebug"
      APK_SOURCE="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
    fi

    (
      cd "$ANDROID_DIR"
      ./gradlew "$GRADLE_TASK" \
        "-PplanrsVersionCode=$VERSION_CODE" \
        "-PplanrsVersionName=$VERSION_NAME" \
        --no-daemon
    )

    if [[ ! -f "$APK_SOURCE" ]]; then
      echo "Expected APK not found at $APK_SOURCE" >&2
      exit 1
    fi

    mkdir -p "$DIST_DIR"
    TMP_APK="$DIST_DIR/planrs.apk.tmp"
    TARGET_APK="$DIST_DIR/planrs.apk"
    cp "$APK_SOURCE" "$TMP_APK"

    SHA256="$(sha256sum "$TMP_APK" | awk '{print $1}')"
    SIZE="$(stat -c '%s' "$TMP_APK")"
    PUBLISHED_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

    APKSIGNER="$(find "$ANDROID_HOME/build-tools" -maxdepth 2 -name apksigner -type f 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "$APKSIGNER" && -x "$APKSIGNER" ]]; then
      "$APKSIGNER" verify --min-sdk-version "$MIN_SDK" "$TMP_APK"
    fi

    mv -f "$TMP_APK" "$TARGET_APK"
    TMP_META="$DIST_DIR/metadata.json.tmp"
    cat > "$TMP_META" <<EOF
{
  "version_code": ${VERSION_CODE},
  "version_name": "${VERSION_NAME}",
  "sha256": "${SHA256}",
  "size": ${SIZE},
  "min_sdk": ${MIN_SDK},
  "published_at": "${PUBLISHED_AT}"
}
EOF
    mv -f "$TMP_META" "$DIST_DIR/metadata.json"
    echo "Published Android APK: $TARGET_APK (v${VERSION_NAME}, code=${VERSION_CODE}, size=${SIZE}, sha256=${SHA256})"
    ;;
  *)
    echo "Usage: bash scripts/android-build.sh [test|debug|release]" >&2
    exit 1
    ;;
esac
