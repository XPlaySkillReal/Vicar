// What lives outside Dart: where the phone keeps its pairing, and (Android)
// the background connection that shows notifications while the app is closed.
//
// Android: the pairing is kept by the app's native side (Kotlin), the token
// encrypted with a key in the Android Keystore, because the background
// service reads it too, also right after a reboot.
// iOS: the Keychain (flutter_secure_storage). iOS lets no app keep a
// connection in the background, so there are no notifications there.

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'update.dart';

class Pairing {
  Pairing({required this.server, required this.token, this.pin, this.deviceId});

  final Uri server;
  final String token;
  final String? pin;
  final String? deviceId;

  Map<String, Object?> toMap() => {'url': server.toString(), 'token': token, 'pin': pin, 'deviceId': deviceId};

  static Pairing? fromMap(Map<Object?, Object?>? m) {
    final url = m?['url'] as String?;
    final token = m?['token'] as String?;
    if (url == null || token == null) return null;
    return Pairing(server: Uri.parse(url), token: token, pin: m?['pin'] as String?, deviceId: m?['deviceId'] as String?);
  }
}

/// The background connection's state, for the settings screen.
class BackgroundState {
  BackgroundState({required this.enabled, required this.state, this.error, required this.heartbeat, required this.batteryOptimized});

  final bool enabled;
  final String state; // stopped | connecting | connected | waiting
  final String? error;
  final int heartbeat;
  final bool batteryOptimized;
}

class NativeBridge {
  NativeBridge._();
  static final instance = NativeBridge._();

  static const _channel = MethodChannel('vicar/native');
  static const _secure = FlutterSecureStorage();

  /// Android's side answers (Kotlin). A test may say so itself.
  @visibleForTesting
  static bool? android;

  bool get hasBackground => android ?? Platform.isAndroid;

  /// Called when a notification or a vicar:// link opened the running app.
  final _intents = StreamController<void>.broadcast();
  Stream<void> get intents => _intents.stream;

  void init() {
    if (!hasBackground) return;
    _channel.setMethodCallHandler((call) async {
      switch (call.method) {
        case 'intent':
          _intents.add(null);
        case 'updateProgress':
          Updates.instance.onProgress(call.arguments as int);
        case 'updateFailed':
          Updates.instance.onFailed(call.arguments as String);
      }
    });
  }

  Future<Pairing?> load() async {
    if (hasBackground) return Pairing.fromMap(await _channel.invokeMapMethod<Object?, Object?>('load'));
    final values = await _secure.readAll();
    return Pairing.fromMap(values);
  }

  Future<void> save(Pairing p) async {
    if (hasBackground) return _channel.invokeMethod('save', p.toMap());
    for (final e in p.toMap().entries) {
      if (e.value == null) {
        await _secure.delete(key: e.key);
      } else {
        await _secure.write(key: e.key, value: e.value as String);
      }
    }
  }

  Future<void> clear() async {
    if (hasBackground) return _channel.invokeMethod('clear');
    await _secure.deleteAll();
  }

  Future<BackgroundState?> background() async {
    if (!hasBackground) return null;
    final m = await _channel.invokeMapMethod<String, Object?>('backgroundState');
    if (m == null) return null;
    return BackgroundState(
      enabled: m['enabled'] as bool? ?? false,
      state: m['state'] as String? ?? 'stopped',
      error: m['error'] as String?,
      heartbeat: m['heartbeat'] as int? ?? 240,
      batteryOptimized: m['batteryOptimized'] as bool? ?? false,
    );
  }

  Future<void> setBackground({required bool enabled, int? heartbeat}) async {
    if (!hasBackground) return;
    await _channel.invokeMethod('setBackground', {'enabled': enabled, 'heartbeat': ?heartbeat});
  }

  /// The setting that stops notifications while the app is in front.
  Future<void> setWhileOpen(bool value) async {
    if (hasBackground) await _channel.invokeMethod('setWhileOpen', value);
  }

  Future<void> requestBatteryExemption() async {
    if (hasBackground) await _channel.invokeMethod('requestBatteryExemption');
  }

  /// A name for this phone in Vicar's list, like "Google Pixel 9".
  Future<String> deviceName() async {
    if (hasBackground) return await _channel.invokeMethod<String>('deviceName') ?? 'Android';
    return 'iPhone';
  }

  /// The installed app (Android).
  Future<({int code, String name})> version() async {
    final m = await _channel.invokeMapMethod<String, Object?>('version');
    return (code: m?['code'] as int? ?? 0, name: m?['name'] as String? ?? '');
  }

  /// Whether Android lets Vicar install its own update.
  Future<bool> mayInstall() async => await _channel.invokeMethod<bool>('mayInstall') ?? false;

  /// Load and install the app Vicar hands out. False: Android's switch for it was opened instead.
  Future<bool> installUpdate(String sha256) async => await _channel.invokeMethod<bool>('installUpdate', sha256) ?? false;

  /// A Vicar view a tapped notification wants to show ("#/t/…"), once.
  Future<String?> takeOpen() async => hasBackground ? _channel.invokeMethod<String>('takeOpen') : null;

  /// A vicar://pair link the app was opened with, once.
  Future<String?> takeLink() async => hasBackground ? _channel.invokeMethod<String>('takeLink') : null;
}
