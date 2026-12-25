// The app's proxy against a stand-in Vicar on this machine.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:vicar/proxy.dart';

void main() {
  late HttpServer upstream;
  late VicarProxy proxy;
  final seen = <String, String?>{};

  setUp(() async {
    upstream = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    upstream.listen((req) async {
      seen['auth'] = req.headers.value('authorization');
      seen['origin'] = req.headers.value('origin');
      seen['cookie'] = req.headers.value('cookie');
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final ws = await WebSocketTransformer.upgrade(req);
        ws.listen((m) => ws.add(m is String ? 'echo:$m' : m));
        return;
      }
      if (req.uri.path == '/cached') {
        req.response.statusCode = 304;
        req.response.headers.set('etag', '"v1"');
        return req.response.close();
      }
      if (req.uri.path == '/big.js') {
        // Compressed like Vicar's static files.
        req.response.headers.set('content-encoding', 'gzip');
        req.response.headers.contentType = ContentType('text', 'javascript');
        req.response.add(gzip.encode(utf8.encode('x' * 50000)));
        return req.response.close();
      }
      if (req.uri.path == '/moved') {
        req.response.statusCode = 302;
        req.response.headers.set('location', 'http://127.0.0.1:${upstream.port}/#/settings');
        return req.response.close();
      }
      final body = await utf8.decoder.bind(req).join();
      req.response.headers.add('set-cookie', 'vicar_session=secret; HttpOnly');
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode({'method': req.method, 'path': req.uri.toString(), 'body': body}));
      await req.response.close();
    });
    proxy = VicarProxy(upstream: Uri.parse('http://127.0.0.1:${upstream.port}'), token: 'vd1_test');
    await proxy.start();
  });

  tearDown(() async {
    await proxy.stop();
    await upstream.close(force: true);
  });

  test('requests need the key cookie the entry URL sets', () async {
    final client = HttpClient();
    final base = Uri.parse('http://127.0.0.1:${proxy.port}');
    final denied = await (await client.getUrl(base.resolve('/api/bootstrap'))).close();
    expect(denied.statusCode, 403);
    await denied.drain<void>();

    final wrong = await (await client.getUrl(base.resolve('/__vicar/enter?k=guess'))).close();
    expect(wrong.statusCode, 403);
    await wrong.drain<void>();

    final entryReq = await client.getUrl(proxy.entry('#/s/local/w1:p1'));
    entryReq.followRedirects = false;
    final entry = await entryReq.close();
    expect(entry.statusCode, 302);
    expect(entry.headers.value('location'), '/#/s/local/w1:p1');
    final key = entry.cookies.single;
    await entry.drain<void>();

    final req = await client.postUrl(base.resolve('/api/say?x=1'));
    req.cookies.add(key);
    req.headers.set('origin', 'http://127.0.0.1:${proxy.port}');
    req.headers.contentType = ContentType.json;
    req.write('{"text":"hi"}');
    final res = await req.close();
    expect(res.statusCode, 200);
    final data = jsonDecode(await utf8.decoder.bind(res).join());
    expect(data, {'method': 'POST', 'path': '/api/say?x=1', 'body': '{"text":"hi"}'});
    expect(seen['auth'], 'Bearer vd1_test', reason: 'the proxy signs requests with the token');
    expect(seen['origin'], isNull, reason: 'the local origin is not passed on');
    expect(seen['cookie'], isNull, reason: 'the key cookie stays local');
    expect(res.headers['set-cookie'], isNull, reason: 'Vicar cookies do not reach the page');
    client.close();
  });

  test('compressed bodies, 304s and redirects', () async {
    final client = HttpClient();
    final entryReq = await client.getUrl(proxy.entry());
    entryReq.followRedirects = false;
    final entry = await entryReq.close();
    final key = entry.cookies.single;
    await entry.drain<void>();
    Future<HttpClientResponse> get(String path) async {
      final req = await client.getUrl(Uri.parse('http://127.0.0.1:${proxy.port}$path'));
      req.followRedirects = false;
      req.cookies.add(key);
      return req.close();
    }

    final big = await get('/big.js');
    expect(big.statusCode, 200);
    expect((await utf8.decoder.bind(big).join()).length, 50000);

    final cached = await get('/cached');
    expect(cached.statusCode, 304);
    expect(cached.headers.value('etag'), '"v1"');
    await cached.drain<void>();

    final moved = await get('/moved');
    expect(moved.statusCode, 302);
    expect(moved.headers.value('location'), '/#/settings', reason: 'redirects to Vicar stay in the proxy');
    await moved.drain<void>();
    client.close();
  });

  test('a Vicar that is away: 502, and the reason for the screen', () async {
    final gone = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final port = gone.port;
    await gone.close(force: true);
    final away = VicarProxy(upstream: Uri.parse('http://127.0.0.1:$port'), token: 't');
    await away.start();
    addTearDown(away.stop);
    final client = HttpClient();
    addTearDown(() => client.close(force: true));
    final enter = await client.getUrl(away.entry());
    enter.followRedirects = false;
    final cookie = (await enter.close()).cookies.single;
    final req = await client.getUrl(Uri.parse('http://127.0.0.1:${away.port}/'));
    req.cookies.add(cookie);
    expect((await req.close()).statusCode, 502);
    expect(away.lastError, isNotNull);
  });

  test('a running proxy needs no revival', () async {
    expect(await proxy.revive(), isFalse);
  });

  test('the WebSocket is passed through with the token', () async {
    final client = HttpClient();
    final entryReq = await client.getUrl(proxy.entry());
    entryReq.followRedirects = false;
    final entry = await entryReq.close();
    final key = entry.cookies.single;
    await entry.drain<void>();
    final ws = await WebSocket.connect('ws://127.0.0.1:${proxy.port}/ws', headers: {'cookie': '${key.name}=${key.value}'});
    ws.add('ping');
    expect(await ws.first, 'echo:ping');
    expect(seen['auth'], 'Bearer vd1_test');
    await ws.close();
    client.close();
  });
}
