#!/bin/zsh
# Build the Inkling wrapper, install it on a connected iPad, and launch it — no Xcode UI needed.
#
# Usage:
#   ./run-on-ipad.sh                 # load the Vite dev server on this Mac (http://<mac>.local:5173)
#   ./run-on-ipad.sh <url>           # load some other URL
#   ./run-on-ipad.sh --keep-url      # reinstall/relaunch, keep whatever URL the app last used
#
# Optional env overrides:
#   TEAM=XXXXXXXXXX        Apple developer team ID to sign with (default: the one in the project)
#   BUNDLE_ID=com.foo.bar  bundle identifier (change it if signing with a personal team)
#   DEVICE=<udid|name>     which device (default: first connected iPad)
#
# One-time prerequisite: an Apple ID signed in under Xcode > Settings > Accounts.
set -euo pipefail
cd "${0:A:h}"

URL_ARG=()
case "${1:-}" in
  --keep-url) ;;
  "") URL_ARG=(-inklingURL "http://$(scutil --get LocalHostName).local:5173") ;;
  *) URL_ARG=(-inklingURL "$1") ;;
esac

DERIVED="build"
SIGN_ARGS=(-allowProvisioningUpdates -allowProvisioningDeviceRegistration)
[[ -n "${TEAM:-}" ]] && SIGN_ARGS+=(DEVELOPMENT_TEAM="$TEAM")
[[ -n "${BUNDLE_ID:-}" ]] && SIGN_ARGS+=(PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID")

if [[ -z "${DEVICE:-}" ]]; then
  DEVICE=$(xcrun devicectl list devices 2>/dev/null | awk '/iPad/ && /available/ { for (i=1;i<=NF;i++) if ($i ~ /^[0-9A-F]{8}-[0-9A-F]{16}$/) { print $i; exit } }')
  [[ -z "$DEVICE" ]] && { echo "No connected iPad found. Plug it in (or put it on the same Wi-Fi) and unlock it."; exit 1; }
fi

echo "==> Building (device $DEVICE)…"
xcodebuild -project Inkling.xcodeproj -scheme Inkling -configuration Debug \
  -destination "id=$DEVICE" -derivedDataPath "$DERIVED" \
  "${SIGN_ARGS[@]}" build -quiet

APP="$DERIVED/Build/Products/Debug-iphoneos/Inkling.app"
BID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")

echo "==> Installing $BID…"
xcrun devicectl device install app --device "$DEVICE" "$APP" >/dev/null

echo "==> Launching ${URL_ARG[2]:-(last used URL)}…"
xcrun devicectl device process launch --device "$DEVICE" --terminate-existing "$BID" -- "${URL_ARG[@]}" >/dev/null
echo "Done."
