# Vicar app

Vicar on your phone: the web UI, plus notifications when an agent needs your
answer or a task is done (Android, also while the app is closed).

## Use it

1. Install the app. Vicar offers the Android build it finds on its machine
   under Settings → Phone app (built as below); otherwise take it from the
   [releases](https://github.com/XPlaySkillReal/Vicar/releases).
2. In Vicar, open Settings → Phone app → Pair a phone.
3. In the app, tap **Scan code**. Or enter the address and the code by hand;
   then compare the certificate fingerprint the app shows with the one in
   Vicar.

The phone has to reach Vicar: at home or over your VPN. In the app's settings
(the phone icon at the bottom of Vicar's sidebar) you pick what you are told
about, how often the background connection checks in, and you can unpair.

**Battery:** the background connection is one idle HTTP response; nothing
travels between notifications except a short line every few minutes (2–15,
your choice). Android may still pause it while the phone sleeps; allowing
Vicar to ignore battery optimization (the app offers it) makes notifications
arrive on time.

**iPhone:** iOS lets no app keep a connection in the background, and Vicar
uses no push service, so on iPhone there are no notifications while the app
is closed. Everything else works.

## Build it

You need [Flutter](https://docs.flutter.dev/get-started/install) (3.50 or
newer) and, for Android, the Android SDK and a JDK 17+.

```sh
cd app
flutter pub get
flutter test
cd ..
VICAR_SERVER=192.168.0.10:3077 scripts/build-android.sh
```

The script builds for arm64 (Android phones of the last years) and puts the
APK in `dist/vicar-android.apk`. Vicar offers it for download from there
(Settings → Phone app, with a QR code for the phone), and a deploy that
carries `dist/` brings it along. `VICAR_SERVER` is optional: the address the
app suggests when you pair by hand, compiled into that build only. A plain
`flutter build apk --release` works too; Vicar then picks up
`build/app/outputs/flutter-apk/app-release.apk`.

**Signing:** release builds use the key named in `android/key.properties`
(not in git):

```properties
storeFile=vicar-release.jks
storePassword=…
keyAlias=vicar
keyPassword=…
```

Without it the build stops (`VICAR_DEBUG_SIGNED=1` signs with the debug key, to try something out). Keep the key safe: an update
installs over the app only if it is signed with the same key.

**iOS** needs a Mac with Xcode: `flutter build ios`, then sign and install
from Xcode.

**Icons** come from `tool/icons.py` (it draws the logo of
`scripts/desktop-icon/vicar.svg`; no dependencies). The adaptive icon, the notification
symbol and `VicarMark` in `lib/theme.dart` hold the same shapes.

**Updates:** raise `version:` in `pubspec.yaml`, also the number after the `+`, and
build with the script. Phones with an older app offer the new one when they open Vicar, in its sidebar and
under Settings → Phone app. Apps before 1.3 have no button there; the page links them to the
download in the browser, to install once by hand.

## How it works

- `lib/proxy.dart`: the web view loads the UI from a small proxy on
  `127.0.0.1`, which forwards requests and the WebSocket to Vicar with the
  phone's token and checks the pinned certificate.
- `lib/net.dart`: requests to Vicar, certificate pinning.
- `android/app/src/main/kotlin/…/NotifyService.kt`: the background
  connection (a foreground service) and the notifications; `Receivers.kt`
  answers from notification buttons and restarts it after a reboot.

More in [docs/architecture.md](../docs/architecture.md#phone-app) and
[docs/security.md](../docs/security.md#phone-app).
