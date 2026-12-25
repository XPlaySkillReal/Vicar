// A small proxy inside the app between the web view and Vicar.
//
// The web view loads http://127.0.0.1:<port>/ and the proxy forwards every
// request and the WebSocket to Vicar, adding the phone's token and checking
// the pinned certificate. This way
//   - Vicar's self-signed certificate works for the page and the WebSocket on
//     Android and iOS alike (web views offer no reliable hook for the latter),
//   - the page counts as a secure origin (localhost), so the microphone works
//     even when Vicar runs without TLS,
//   - the token never reaches the page or a cookie.
// Other apps on the phone could reach 127.0.0.1 too, so every request must
// carry a random key the proxy hands only to the web view (as a cookie set by
// the first URL it loads).

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'net.dart';

class VicarProxy {
  VicarProxy({required this.upstream, required this.token, this.pin}) : _client = pinnedClient(pin);

  final Uri upstream;
  final String token;
  final String? pin;
  final HttpClient _client;
  final String _key = _randomKey();
  HttpServer? _server;

  /// Why the last request did not get through, for the screen in place of the page.
  String? lastError;

  static const _cookie = 'vicar_app';

  /// The same port every time if it is free, so the page keeps its origin
  /// (and with it what Vicar's UI remembers in local storage).
  static const preferredPort = 47077;

  int get port => _server!.port;

  Future<void> start() async {
    _serve(await _bind(preferredPort));
  }

  void _serve(HttpServer server) {
    _server = server;
    // Vicar's own headers go through unchanged; add none of Dart's defaults.
    server.defaultResponseHeaders.clear();
    server.listen((req) => _handle(req).catchError((Object e) => _fail(req, e)));
  }

  static Future<HttpServer> _bind(int port) async {
    try {
      return await HttpServer.bind(InternetAddress.loopbackIPv4, port);
    } on SocketException {
      return HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    }
  }

  /// iOS may take a sleeping app's listening socket away. True if the proxy
  /// had to start again (the page then needs a reload: maybe another port).
  Future<bool> revive() async {
    final server = _server;
    if (server != null) {
      try {
        final probe = await Socket.connect(InternetAddress.loopbackIPv4, server.port, timeout: const Duration(seconds: 1));
        probe.destroy();
        return false;
      } catch (_) {
        await server.close(force: true);
      }
    }
    _serve(await _bind(server?.port ?? preferredPort));
    return true;
  }

  Future<void> stop() async {
    await _server?.close(force: true);
    _server = null;
    _client.close(force: true);
  }

  /// The first URL for the web view: sets the key cookie, then opens `hash`
  /// (a Vicar view like "#/s/local/w1:p1", or empty).
  Uri entry([String hash = '']) => Uri(scheme: 'http', host: '127.0.0.1', port: port, path: '/__vicar/enter', queryParameters: {'k': _key, if (hash.isNotEmpty) 'to': hash});

  Future<void> _handle(HttpRequest req) async {
    final res = req.response;
    if (req.uri.path == '/__vicar/enter') {
      if (req.uri.queryParameters['k'] != _key) return _deny(req);
      final to = req.uri.queryParameters['to'] ?? '';
      res.headers.add(HttpHeaders.setCookieHeader, '$_cookie=$_key; Path=/; HttpOnly; SameSite=Strict');
      res.headers.set(HttpHeaders.cacheControlHeader, 'no-store');
      res.statusCode = HttpStatus.found;
      res.headers.set(HttpHeaders.locationHeader, '/${RegExp(r'^#/[\w%/:.\-]*$').hasMatch(to) ? to : ''}');
      return res.close();
    }
    if (!req.cookies.any((c) => c.name == _cookie && c.value == _key)) return _deny(req);
    if (WebSocketTransformer.isUpgradeRequest(req)) return _webSocket(req);
    return _http(req);
  }

  Future<void> _http(HttpRequest req) async {
    final out = await _client.openUrl(req.method, upstream.replace(path: req.uri.path, query: req.uri.hasQuery ? req.uri.query : null));
    out.followRedirects = false;
    for (final name in const ['content-type', 'accept', 'accept-language', 'if-none-match', 'if-modified-since', 'range']) {
      final v = req.headers.value(name);
      if (v != null) out.headers.set(name, v);
    }
    // No Origin/Referer: they would name 127.0.0.1, which Vicar's same-origin
    // check rightly refuses; the token is what authenticates.
    out.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
    await out.addStream(req);
    final upstreamRes = await out.close();
    final res = req.response;
    res.statusCode = upstreamRes.statusCode;
    // Lengths and encodings are the proxy's own (bodies arrive uncompressed).
    upstreamRes.headers.forEach((name, values) {
      if (const {'set-cookie', 'transfer-encoding', 'connection', 'keep-alive', 'content-encoding', 'content-length'}.contains(name)) return;
      for (final v in values) {
        res.headers.add(name, v);
      }
    });
    // Redirects stay inside the proxy.
    final location = upstreamRes.headers.value(HttpHeaders.locationHeader);
    final target = location == null ? null : Uri.tryParse(location);
    if (target != null && target.hasScheme && target.origin == upstream.origin) {
      final local = '${target.path.isEmpty ? '/' : target.path}${target.hasQuery ? '?${target.query}' : ''}${target.hasFragment ? '#${target.fragment}' : ''}';
      res.headers.set(HttpHeaders.locationHeader, local);
    }
    await res.addStream(upstreamRes);
    await res.close();
  }

  Future<void> _webSocket(HttpRequest req) async {
    final scheme = upstream.scheme == 'https' ? 'wss' : 'ws';
    final url = upstream.replace(scheme: scheme, path: req.uri.path, query: req.uri.hasQuery ? req.uri.query : null);
    WebSocket remote;
    try {
      remote = await WebSocket.connect(url.toString(), headers: {HttpHeaders.authorizationHeader: 'Bearer $token'}, customClient: _client);
    } catch (e) {
      req.response.statusCode = HttpStatus.badGateway;
      await req.response.close();
      return;
    }
    final local = await WebSocketTransformer.upgrade(req);
    remote.pingInterval = const Duration(seconds: 25);
    remote.listen(local.add, onDone: () => local.close(_sendable(remote.closeCode)), onError: (_) => local.close(WebSocketStatus.goingAway), cancelOnError: true);
    local.listen(remote.add, onDone: () => remote.close(_sendable(local.closeCode)), onError: (_) => remote.close(), cancelOnError: true);
  }

  Future<void> _deny(HttpRequest req) async {
    req.response.statusCode = HttpStatus.forbidden;
    await req.response.close();
  }

  Future<void> _fail(HttpRequest req, Object error) async {
    try {
      lastError = error is HandshakeException ? 'The certificate is not the one this phone was paired with.' : '$error';
      req.response.statusCode = HttpStatus.badGateway;
      req.response.headers.contentType = ContentType.json;
      final message = error is HandshakeException ? 'The certificate is not the one this phone was paired with.' : 'Cannot reach Vicar: $error';
      req.response.write(jsonEncode({'error': message}));
      await req.response.close();
    } catch (_) {
      // The response was already under way; nothing more to say.
    }
  }

  /// A close code that may be sent on (1005/1006 only describe what happened).
  static int? _sendable(int? code) => code == null || code == 1005 || code == 1006 || code == 1015 ? null : code;

  static String _randomKey() {
    final r = Random.secure();
    return List.generate(24, (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
  }
}
