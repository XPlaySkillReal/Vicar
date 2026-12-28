// A newer app on Vicar: offered when the app opens, installed with one tap
// (Updater.kt). Android only; iOS apps come through Xcode.

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'net.dart';
import 'platform.dart';
import 'strings.dart';

/// The app Vicar hands out, when it is newer than the installed one.
class AppUpdate {
  AppUpdate({required this.name, required this.code, required this.sha256});

  final String name;
  final int code;
  final String sha256;

  /// [info]: Vicar's answer at /api/app. Null when there is nothing newer.
  static AppUpdate? newer(Map<String, dynamic> info, int installed) {
    final v = info['version'];
    if (v is! Map) return null;
    final code = v['code'], name = v['name'], sha256 = v['sha256'];
    if (code is! int || name is! String || sha256 is! String) return null;
    return code > installed ? AppUpdate(name: name, code: code, sha256: sha256) : null;
  }
}

class Updates extends ChangeNotifier {
  Updates._();
  static final instance = Updates._();

  static const _every = Duration(hours: 1);

  /// The installed version, like "1.2.0"; null until asked, and on iOS.
  String? installed;
  AppUpdate? available;

  /// Percent downloaded while it runs.
  int? progress;
  String? error;

  DateTime? _asked;
  int? _later; // the version put off until the app starts again
  bool _waitsForPermission = false;

  bool get offered => available != null && (available!.code != _later || progress != null);

  /// Ask Vicar for a newer app; now and then on its own, at once with [force].
  Future<void> check(Pairing pairing, {bool force = false}) async {
    if (!NativeBridge.instance.hasBackground || progress != null) return;
    final now = DateTime.now();
    if (!force && _asked != null && now.difference(_asked!) < _every) return;
    final api = VicarApi(pairing.server, token: pairing.token, pin: pairing.pin);
    try {
      final version = await NativeBridge.instance.version();
      installed = version.name;
      available = AppUpdate.newer(await api.request('GET', '/api/app'), version.code);
      _asked = now;
      if (force) {
        _later = null;
        error = null;
      }
    } on VicarError catch (e) {
      if (force) error = e.message;
    } on PlatformException catch (e) {
      if (force) error = e.message ?? e.code;
    } finally {
      api.close();
    }
    notifyListeners();
  }

  void later() {
    _later = available?.code;
    error = null;
    notifyListeners();
  }

  /// "Update app" on Vicar's page: look and install at once. Null when it is on
  /// its way (the banner shows the rest), else what to tell the user.
  Future<String?> checkAndInstall(Pairing pairing) async {
    if (progress != null) return null;
    await check(pairing, force: true);
    if (error != null) return error;
    if (available == null) return t('This is the newest version.');
    await install();
    return null;
  }

  Future<void> install() async {
    final update = available;
    if (update == null || progress != null) return;
    error = null;
    try {
      if (!await NativeBridge.instance.installUpdate(update.sha256)) {
        _waitsForPermission = true; // Android's switch is open; go on when it is set (resumed)
        return;
      }
    } on PlatformException catch (e) {
      return onFailed(e.message ?? e.code);
    }
    _waitsForPermission = false;
    progress = 0;
    notifyListeners();
  }

  /// Back in the app, perhaps from Android's switch for installing apps.
  Future<void> resumed() async {
    if (!_waitsForPermission) return;
    _waitsForPermission = false;
    if (await NativeBridge.instance.mayInstall()) return install();
    error = t('Android does not let Vicar install apps yet. Tap “Update” and allow it.');
    notifyListeners();
  }

  void onProgress(int percent) {
    progress = percent;
    notifyListeners();
  }

  /// [message] is empty when the user declined.
  void onFailed(String message) {
    progress = null;
    error = message.isEmpty ? null : t('The update failed: {error}', {'error': message});
    notifyListeners();
  }
}
