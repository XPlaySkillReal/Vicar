// What a pairing QR code (or link) holds, and addresses typed by hand.

/// The Vicar this build was made for, filled in when you enter it by hand
/// (`flutter build apk --dart-define=VICAR_SERVER=192.168.0.10:3077`).
/// Empty in builds without it.
const String defaultServer = String.fromEnvironment('VICAR_SERVER');

/// An address as you would type it: host:port, with the scheme only for http.
String addressText(Uri server) {
  final port = server.hasPort ? ':${server.port}' : '';
  return server.scheme == 'http' ? 'http://${server.host}$port' : '${server.host}$port';
}

/// Whether a link on Vicar's page may leave the app: web pages and mail only.
bool opensOutside(Uri uri) => const {'http', 'https', 'mailto'}.contains(uri.scheme);

/// A pairing code shown in Vicar under Settings → Phone app.
class PairingLink {
  PairingLink({required this.server, required this.code, this.fingerprint});

  /// Where Vicar is, e.g. https://192.168.0.10:3077 (no path).
  final Uri server;

  /// One-time code, like ABCD-EF23.
  final String code;

  /// SHA-256 of Vicar's self-signed certificate (hex), to pin; null for http
  /// or a certificate the phone trusts anyway.
  final String? fingerprint;

  static final _code = RegExp(r'^[A-Z0-9]{4}-[A-Z0-9]{4}$');
  static final _fingerprint = RegExp(r'^[0-9a-f]{64}$');

  /// Reads `https://host:port/pair.html#c=CODE&fp=FP` (the QR code) or
  /// `vicar://pair?u=https://host:port&c=CODE&fp=FP` (the pairing page's
  /// button). Anything else is null.
  static PairingLink? parse(String raw) {
    final u = Uri.tryParse(raw.trim());
    if (u == null) return null;
    Uri? server;
    Map<String, String> params;
    if (u.scheme == 'vicar' && u.host == 'pair') {
      params = u.queryParameters;
      server = normalizeAddress(params['u'] ?? '', defaultScheme: null);
    } else if ((u.scheme == 'https' || u.scheme == 'http') && u.path == '/pair.html') {
      params = Uri.splitQueryString(u.fragment);
      server = Uri(scheme: u.scheme, host: u.host, port: u.port);
    } else {
      return null;
    }
    final code = (params['c'] ?? '').toUpperCase();
    final fp = params['fp']?.toLowerCase();
    if (server == null || !_code.hasMatch(code)) return null;
    if (fp != null && !_fingerprint.hasMatch(fp)) return null;
    return PairingLink(server: server, code: code, fingerprint: server.scheme == 'https' ? fp : null);
  }
}

/// A typed address made usable: `192.168.0.10` → `https://192.168.0.10:3077`
/// (Vicar's port), `https://vicar.example.com` → port 443 (behind a proxy).
/// Null when it is not an address. With `defaultScheme: null`, a scheme is required.
Uri? normalizeAddress(String input, {String? defaultScheme = 'https'}) {
  var s = input.trim();
  if (s.isEmpty) return null;
  final bare = !s.contains('://');
  if (bare) {
    if (defaultScheme == null) return null;
    s = '$defaultScheme://$s';
  }
  final u = Uri.tryParse(s);
  if (u == null || (u.scheme != 'https' && u.scheme != 'http') || u.host.isEmpty) return null;
  if (u.path.isNotEmpty && u.path != '/') return null;
  final port = u.hasPort ? u.port : (bare ? 3077 : (u.scheme == 'https' ? 443 : 80));
  return Uri(scheme: u.scheme, host: u.host, port: port);
}

/// A pairing code typed by hand: letters and digits, any case and spacing.
String? normalizeCode(String input) {
  final raw = input.toUpperCase().replaceAll(RegExp(r'[^A-Z0-9]'), '');
  if (raw.length != 8) return null;
  return '${raw.substring(0, 4)}-${raw.substring(4)}';
}

/// "ab12cd…" → "AB12 CD34 …" for comparing by eye.
String formatFingerprint(String fp) {
  final up = fp.toUpperCase();
  final parts = <String>[];
  for (var i = 0; i < up.length; i += 4) {
    parts.add(up.substring(i, i + 4 > up.length ? up.length : i + 4));
  }
  return parts.join(' ');
}
