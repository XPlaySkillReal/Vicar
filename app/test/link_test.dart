import 'package:flutter_test/flutter_test.dart';
import 'package:vicar/link.dart';

void main() {
  const fp = 'fe425a5622018a2c458ba3e6e73f5278e187b20bccfae189902b57ff0fbd08dd';

  test('reads the QR code link', () {
    final link = PairingLink.parse('https://192.168.0.11:3077/pair.html#c=LK4F-8NT8&fp=$fp')!;
    expect(link.server.toString(), 'https://192.168.0.11:3077');
    expect(link.code, 'LK4F-8NT8');
    expect(link.fingerprint, fp);
  });

  test('the pairing page\'s link keeps a default port (location.origin omits it)', () {
    final link = PairingLink.parse('vicar://pair?u=https%3A%2F%2Fvicar.example.com&c=LK4F-8NT8')!;
    expect(link.server.port, 443);
  });

  test('reads the vicar:// link from the pairing page', () {
    final link = PairingLink.parse('vicar://pair?u=https%3A%2F%2Fvicar.lan%3A3077&c=lk4f-8nt8&fp=$fp')!;
    expect(link.server.toString(), 'https://vicar.lan:3077');
    expect(link.code, 'LK4F-8NT8');
    expect(link.fingerprint, fp);
  });

  test('no pin for http, and nothing that is not a pairing link', () {
    expect(PairingLink.parse('http://10.0.0.2:3077/pair.html#c=LK4F-8NT8&fp=$fp')!.fingerprint, isNull);
    for (final bad in [
      'https://x/pair.html#c=nope',
      'https://x/other#c=LK4F-8NT8',
      'https://x/pair.html#c=LK4F-8NT8&fp=zz',
      'vicar://pair?c=LK4F-8NT8',
      'vicar://pair?u=x.lan&c=LK4F-8NT8',
      'hello',
      '',
    ]) {
      expect(PairingLink.parse(bad), isNull, reason: bad);
    }
  });

  test('typed addresses and codes', () {
    expect(normalizeAddress('192.168.0.10').toString(), 'https://192.168.0.10:3077');
    expect(normalizeAddress('http://vicar.lan:8080/').toString(), 'http://vicar.lan:8080');
    expect(normalizeAddress('vicar.lan').toString(), 'https://vicar.lan:3077', reason: 'a bare address means Vicar itself');
    expect(normalizeAddress('https://vicar.example.com').toString(), 'https://vicar.example.com', reason: 'with a scheme, its own port (a proxy)');
    expect(normalizeAddress(' https://[fd00::1]:3077 ').toString(), 'https://[fd00::1]:3077');
    expect(normalizeAddress('ftp://x'), isNull);
    expect(normalizeAddress('https://x/some/path'), isNull);
    expect(normalizeCode('lk4f 8nt8'), 'LK4F-8NT8');
    expect(normalizeCode('lk4f-8nt'), isNull);
    expect(formatFingerprint('ab12cd34ef'), 'AB12 CD34 EF');
  });

  test('an address as you would type it again', () {
    expect(addressText(Uri.parse('https://192.168.0.10:3077')), '192.168.0.10:3077');
    expect(addressText(Uri.parse('http://vicar.lan:8080')), 'http://vicar.lan:8080');
    expect(normalizeAddress(addressText(Uri.parse('https://10.0.0.2:3077'))), Uri.parse('https://10.0.0.2:3077'));
  });

  test('only web and mail links leave the app', () {
    for (final ok in ['https://example.com/a', 'http://example.com', 'HTTPS://example.com', 'mailto:me@example.com']) {
      expect(opensOutside(Uri.parse(ok)), isTrue, reason: ok);
    }
    for (final no in ['intent://x#Intent;scheme=vicar;end', 'tel:123', 'sms:123', 'file:///etc/hosts', 'vicar://pair?u=x', 'content://x/y', 'javascript:alert(1)', '/a']) {
      expect(opensOutside(Uri.parse(no)), isFalse, reason: no);
    }
  });
}
