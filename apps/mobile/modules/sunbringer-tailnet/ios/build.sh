#!/bin/bash
set -euo pipefail
cd "${PODS_TARGET_SRCROOT}/.."
product="${PODS_CONFIGURATION_BUILD_DIR}/SunbringerTailnetGo"
framework="$product/Tailnet.framework"
case "$PLATFORM_NAME" in
  iphoneos) platform=ios ;;
  iphonesimulator) platform=iossimulator ;;
  *) echo "Unsupported tailnet platform: $PLATFORM_NAME" >&2; exit 1 ;;
esac
targets=()
for arch in $ARCHS; do
  case "$arch" in
    arm64) targets+=("$platform/arm64") ;;
    x86_64) targets+=("$platform/amd64") ;;
    *) echo "Unsupported tailnet architecture: $arch" >&2; exit 1 ;;
  esac
done
target=$(IFS=,; echo "${targets[*]}")
fingerprint=$({
  printf '%s\n' "$target" "$IPHONEOS_DEPLOYMENT_TARGET" "$XCODE_PRODUCT_BUILD_VERSION" "$SDK_PRODUCT_BUILD_VERSION"
  find go scripts ios/build.sh -type f -exec shasum -a 256 {} + | LC_ALL=C sort
} | shasum -a 256)
if [[ -f "$framework/Tailnet" && -f "$product/fingerprint" && "$(cat "$product/fingerprint")" == "$fingerprint" ]]; then
  exit 0
fi

if [[ -f "$PODS_ROOT/../.xcode.env" ]]; then source "$PODS_ROOT/../.xcode.env"; fi
if [[ -f "$PODS_ROOT/../.xcode.env.local" ]]; then source "$PODS_ROOT/../.xcode.env.local"; fi
mkdir -p "$product"
stage=$(mktemp -d "$product/.build-XXXXXX")
trap 'rm -rf "$stage"' EXIT
"${NODE_BINARY:-node}" scripts/bind.mjs "-target=$target" "-iosversion=$IPHONEOS_DEPLOYMENT_TARGET" '-ldflags=-s -w' -o "$stage/Tailnet.xcframework"
rm -rf "$framework"
mv "$stage"/Tailnet.xcframework/*/Tailnet.framework "$framework"
printf '%s\n' "$fingerprint" > "$product/fingerprint"
