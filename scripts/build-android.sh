#!/bin/sh
# Build the Android app and put it where Vicar hands it out:
# dist/vicar-android.apk (Settings → Phone app, and the pairing page).
#
#   VICAR_SERVER=192.168.0.10:3077 scripts/build-android.sh
#
# VICAR_SERVER is optional: the address the app suggests when you pair by
# hand. It is compiled into this build only, never into the repository.
# Needs Flutter and the Android SDK (app/README.md). arm64 only: that covers
# Android phones of the last years and keeps the download small.
set -eu
cd "$(dirname "$0")/../app"
set -- build apk --release --target-platform android-arm64
if [ -n "${VICAR_SERVER:-}" ]; then set -- "$@" "--dart-define=VICAR_SERVER=$VICAR_SERVER"; fi
flutter "$@"
mkdir -p ../dist
cp build/app/outputs/flutter-apk/app-release.apk ../dist/vicar-android.apk
ls -l ../dist/vicar-android.apk
