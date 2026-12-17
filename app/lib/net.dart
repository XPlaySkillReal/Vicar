// Talking to Vicar: JSON requests with the phone's token, over a connection
// that accepts Vicar's self-signed certificate only if it is the one pinned
// at pairing (certificates the phone trusts anyway are accepted as usual).

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';

/// SHA-256 of a certificate (DER), lowercase hex, as Vicar shows it.
String certFingerprint(X509Certificate cert) => sha256.convert(cert.der).toString();

/// An HttpClient that trusts the system's certificates plus the pinned one.
HttpClient pinnedClient(String? pin) {
  final client = HttpClient()
    ..connectionTimeout = const Duration(seconds: 12)
    ..idleTimeout = const Duration(seconds: 20)
    ..autoUncompress = true;
  // Called only for certificates the system does not trust (or a host name
  // the certificate does not list, e.g. a VPN address): the pin decides.
  client.badCertificateCallback = (cert, host, port) => pin != null && certFingerprint(cert) == pin;
  return client;
}

class VicarError implements Exception {
  VicarError(this.message, {this.status});
  final String message;
  final int? status;

  bool get unauthorized => status == 401;

  @override
  String toString() => message;
}

/// What the phone learns when it connects to Vicar for the first time.
class ServerProbe {
  ServerProbe({required this.fingerprint, required this.trusted, required this.language});

  /// The certificate's fingerprint, when it is not one the phone trusts.
  final String? fingerprint;

  /// True for http (no certificate) or a certificate the phone trusts.
  final bool trusted;

  final String language;
}

class VicarApi {
  VicarApi(this.server, {this.token, this.pin}) : _client = pinnedClient(pin);

  final Uri server;
  final String? token;
  final String? pin;
  final HttpClient _client;

  void close() => _client.close(force: true);

  Future<Map<String, dynamic>> request(String method, String path, {Object? body, Duration timeout = const Duration(seconds: 30)}) async {
    try {
      final req = await _client.openUrl(method, server.resolve(path)).timeout(timeout);
      req.followRedirects = false;
      req.headers.set(HttpHeaders.acceptHeader, 'application/json');
      if (token != null) req.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      if (body != null) {
        req.headers.contentType = ContentType.json;
        req.add(utf8.encode(jsonEncode(body)));
      }
      final res = await req.close().timeout(timeout);
      final text = await res.transform(utf8.decoder).join().timeout(timeout);
      Object? data;
      try {
        data = text.isEmpty ? <String, dynamic>{} : jsonDecode(text);
      } on FormatException {
        data = null;
      }
      final map = data is Map<String, dynamic> ? data : <String, dynamic>{};
      if (res.statusCode >= 400) {
        throw VicarError((map['error'] as String?) ?? 'HTTP ${res.statusCode}', status: res.statusCode);
      }
      return map;
    } on VicarError {
      rethrow;
    } on HandshakeException {
      throw VicarError('The certificate is not the one this phone was paired with.');
    } on TimeoutException {
      throw VicarError('Vicar did not answer in time.');
    } on SocketException catch (e) {
      throw VicarError('Cannot reach Vicar at ${server.host}: ${e.osError?.message ?? e.message}');
    }
  }

  /// Connect once without a pin and report the certificate (pairing by hand).
  static Future<ServerProbe> probe(Uri server) async {
    String? seen;
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 12);
    client.badCertificateCallback = (cert, host, port) {
      seen = certFingerprint(cert);
      return true;
    };
    try {
      final req = await client.getUrl(server.resolve('/api/status')).timeout(const Duration(seconds: 15));
      final res = await req.close().timeout(const Duration(seconds: 15));
      final text = await res.transform(utf8.decoder).join();
      final data = jsonDecode(text);
      if (data is! Map || !data.containsKey('setup')) throw VicarError('That address does not look like Vicar.');
      return ServerProbe(fingerprint: seen, trusted: seen == null, language: (data['language'] as String?) ?? 'en');
    } on SocketException catch (e) {
      throw VicarError('Cannot reach ${server.host}: ${e.osError?.message ?? e.message}');
    } on TimeoutException {
      throw VicarError('${server.host} did not answer in time.');
    } on FormatException {
      throw VicarError('That address does not look like Vicar.');
    } finally {
      client.close(force: true);
    }
  }

  /// Trade a pairing code (or the Vicar password) for this phone's token.
  Future<({String token, String deviceId})> pair({String? code, String? password, required String name, required String platform}) async {
    final res = await request('POST', '/api/devices/pair', body: {
      'code': ?code,
      'password': ?password,
      'name': name,
      'platform': platform,
    });
    final device = res['device'] as Map<String, dynamic>;
    return (token: res['token'] as String, deviceId: device['id'] as String);
  }

  Future<Map<String, dynamic>> me() async => (await request('GET', '/api/devices/me'))['device'] as Map<String, dynamic>;

  Future<Map<String, dynamic>> setNotify(Map<String, bool> notify) async =>
      (await request('PUT', '/api/devices/me', body: {'notify': notify}))['device'] as Map<String, dynamic>;

  Future<void> rename(String name) => request('PUT', '/api/devices/me', body: {'name': name});

  Future<void> sendTest() => request('POST', '/api/notify/test', body: {});

  Future<void> unpair() => request('DELETE', '/api/devices/me');
}
