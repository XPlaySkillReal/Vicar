// Vicar's self-signed certificate is accepted only when it is the pinned one,
// also when it does not name the address used (a VPN address, say).

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:vicar/net.dart';
import 'package:vicar/proxy.dart';

void main() {
  late HttpServer server;
  late Uri url;
  late String pin;

  setUp(() async {
    final ctx = SecurityContext()
      ..useCertificateChain('test/fixtures/test-cert.pem')
      ..usePrivateKey('test/fixtures/test-key.pem');
    server = await HttpServer.bindSecure(InternetAddress.loopbackIPv4, 0, ctx);
    server.listen((req) async {
      req.response.headers.contentType = ContentType.json;
      req.response.write(req.uri.path == '/api/status' ? '{"setup":true,"language":"de"}' : '{"device":{"id":"d1","name":"Pixel","notify":{}}}');
      await req.response.close();
    });
    url = Uri.parse('https://127.0.0.1:${server.port}');
    final probe = await VicarApi.probe(url);
    pin = probe.fingerprint!;
    expect(probe.trusted, isFalse);
    expect(probe.language, 'de');
  });

  tearDown(() => server.close(force: true));

  test('the probe reports the fingerprint Vicar shows (SHA-256 of the DER certificate)', () {
    // openssl x509 -in test/fixtures/test-cert.pem -outform der | sha256sum
    expect(pin, '288e358c47c317df9f8c44132b624fe5d0a52cab8b770e0a19f051998f3de09d');
  });

  test('the API accepts the pinned certificate and refuses any other', () async {
    final ok = VicarApi(url, token: 't', pin: pin);
    expect((await ok.me())['id'], 'd1');
    ok.close();

    final wrong = VicarApi(url, token: 't', pin: 'a' * 64);
    await expectLater(wrong.me(), throwsA(isA<VicarError>().having((e) => e.message, 'message', contains('certificate'))));
    wrong.close();

    final none = VicarApi(url, token: 't');
    await expectLater(none.me(), throwsA(isA<VicarError>()));
    none.close();
  });

  test('the proxy forwards only to the pinned certificate', () async {
    for (final (p, status) in [(pin, 200), ('b' * 64, 502)]) {
      final proxy = VicarProxy(upstream: url, token: 't', pin: p);
      await proxy.start();
      final client = HttpClient();
      final entryReq = await client.getUrl(proxy.entry());
      entryReq.followRedirects = false;
      final entry = await entryReq.close();
      await entry.drain<void>();
      final req = await client.getUrl(Uri.parse('http://127.0.0.1:${proxy.port}/api/devices/me'));
      req.cookies.add(entry.cookies.single);
      final res = await req.close();
      expect(res.statusCode, status, reason: 'pin $p');
      await res.drain<void>();
      client.close();
      await proxy.stop();
    }
  });
}
