// Pairing: scan the code Vicar shows (Settings → Phone app), or enter the
// address and the code (or the Vicar password) by hand.

import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:permission_handler/permission_handler.dart';

import 'link.dart';
import 'net.dart';
import 'platform.dart';
import 'strings.dart';
import 'theme.dart';

/// Before anything secret goes to an address without TLS.
Future<bool> confirmUnencrypted(BuildContext context) async {
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(t('Unencrypted connection')),
      content: Text(t('This Vicar runs without TLS: everything, including your password, travels unencrypted. Only continue at home or over a VPN.')),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(t('Cancel'))),
        FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(t('Continue'))),
      ],
    ),
  );
  return ok ?? false;
}

class PairScreen extends StatefulWidget {
  const PairScreen({super.key, required this.onPaired, this.link});

  final void Function(Pairing pairing) onPaired;

  /// A pairing link the app was opened with (vicar://pair…).
  final PairingLink? link;

  @override
  State<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends State<PairScreen> {
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    final link = widget.link;
    if (link != null) WidgetsBinding.instance.addPostFrameCallback((_) => _openedWith(link));
  }

  /// Any page or app can open such a link: pair only if you meant to.
  Future<void> _openedWith(PairingLink link) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Pair with this Vicar?')),
        content: Text(t('A link wants to pair this phone with {address}. Continue only if that is your Vicar.', {'address': addressText(link.server)})),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(t('Cancel'))),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(t('Pair'))),
        ],
      ),
    );
    if (ok == true && mounted) await _pairWithLink(link);
  }

  Future<void> _scan() async {
    final link = await Navigator.of(context).push<PairingLink>(MaterialPageRoute(builder: (_) => const _ScanPage()));
    if (link != null) await _pairWithLink(link);
  }

  Future<void> _pairWithLink(PairingLink link) async {
    if (link.server.scheme == 'http' && !await _confirmUnencrypted()) return;
    await _pair(link.server, pin: link.fingerprint, code: link.code);
  }

  Future<void> _manual() async {
    final entry = await Navigator.of(context).push<_ManualEntry>(MaterialPageRoute(builder: (_) => const _ManualPage()));
    if (entry == null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final probe = await VicarApi.probe(entry.server);
      if (!mounted) return;
      setState(() => _busy = false);
      if (entry.server.scheme == 'http' && !await _confirmUnencrypted()) return;
      if (!probe.trusted && !await _confirmFingerprint(probe.fingerprint!)) return;
      await _pair(entry.server, pin: probe.fingerprint, code: entry.code, password: entry.password);
    } on VicarError catch (e) {
      setState(() {
        _busy = false;
        _error = e.message;
      });
    }
  }

  Future<void> _pair(Uri server, {String? pin, String? code, String? password}) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final api = VicarApi(server, pin: pin);
    try {
      final name = await NativeBridge.instance.deviceName();
      final res = await api.pair(code: code, password: password, name: name, platform: Platform.isIOS ? 'ios' : 'android');
      final pairing = Pairing(server: server, token: res.token, pin: pin, deviceId: res.deviceId);
      await NativeBridge.instance.save(pairing);
      if (NativeBridge.instance.hasBackground) {
        await Permission.notification.request();
        await NativeBridge.instance.setBackground(enabled: true);
      }
      widget.onPaired(pairing);
    } on VicarError catch (e) {
      setState(() => _error = e.message);
    } finally {
      api.close();
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<bool> _confirmFingerprint(String fp) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Check the certificate')),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(t('Vicar uses its own certificate. Compare its fingerprint with the one in Vicar under Settings → Phone app. Pair only if they match.')),
            const SizedBox(height: 16),
            SelectableText(formatFingerprint(fp), style: const TextStyle(fontFamily: 'monospace', fontSize: 15, height: 1.5)),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(t('Cancel'))),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(t('They match'))),
        ],
      ),
    );
    return ok ?? false;
  }

  Future<bool> _confirmUnencrypted() => confirmUnencrypted(context);

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(28),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const VicarMark(size: 72),
                  const SizedBox(height: 24),
                  Text(t('Vicar on your phone'), style: theme.textTheme.headlineSmall, textAlign: TextAlign.center),
                  const SizedBox(height: 12),
                  Text(
                    t('Talk to your agents, answer their questions and get told when they need you or are done.'),
                    style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant),
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 32),
                  if (_busy) ...[
                    const Center(child: CircularProgressIndicator()),
                    const SizedBox(height: 12),
                    Text(t('Pairing…'), textAlign: TextAlign.center),
                  ] else ...[
                    FilledButton.icon(onPressed: _scan, icon: const Icon(Icons.qr_code_scanner), label: Text(t('Scan code'))),
                    const SizedBox(height: 8),
                    Text(
                      t('In Vicar, open Settings → Phone app → Pair a phone and scan the code shown there.'),
                      style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
                      textAlign: TextAlign.center,
                    ),
                    const SizedBox(height: 20),
                    OutlinedButton(onPressed: _manual, child: Text(t('Enter by hand'))),
                  ],
                  if (_error != null) ...[
                    const SizedBox(height: 20),
                    Text(_error!, style: TextStyle(color: theme.colorScheme.error), textAlign: TextAlign.center),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _ScanPage extends StatefulWidget {
  const _ScanPage();

  @override
  State<_ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<_ScanPage> {
  final _controller = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  bool _done = false;
  DateTime _lastWarning = DateTime(0);

  void _onDetect(BarcodeCapture capture) {
    if (_done) return;
    for (final code in capture.barcodes) {
      final link = PairingLink.parse(code.rawValue ?? '');
      if (link != null) {
        _done = true;
        Navigator.of(context).pop(link);
        return;
      }
    }
    if (DateTime.now().difference(_lastWarning) > const Duration(seconds: 3)) {
      _lastWarning = DateTime.now();
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(t('This is not a Vicar pairing code.'))));
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(t('Scan code'))),
      body: Stack(
        children: [
          MobileScanner(controller: _controller, onDetect: _onDetect),
          Positioned(
            left: 24,
            right: 24,
            bottom: 40,
            child: Text(
              t('Point the camera at the code in Vicar.'),
              textAlign: TextAlign.center,
              style: const TextStyle(color: Colors.white, fontSize: 16, shadows: [Shadow(blurRadius: 6)]),
            ),
          ),
        ],
      ),
    );
  }
}

class _ManualEntry {
  _ManualEntry(this.server, {this.code, this.password});

  final Uri server;
  final String? code;
  final String? password;
}

class _ManualPage extends StatefulWidget {
  const _ManualPage();

  @override
  State<_ManualPage> createState() => _ManualPageState();
}

class _ManualPageState extends State<_ManualPage> {
  final _address = TextEditingController(text: defaultServer);
  final _secret = TextEditingController();
  bool _password = false;
  String? _addressError;
  String? _secretError;

  void _next() {
    final server = normalizeAddress(_address.text);
    final code = _password ? null : normalizeCode(_secret.text);
    setState(() {
      _addressError = server == null ? t('That is not an address like 192.168.0.10:3077.') : null;
      _secretError = !_password && code == null ? t('The code has 8 letters and digits, like ABCD-EF23.') : null;
    });
    if (server == null || (!_password && code == null) || (_password && _secret.text.isEmpty)) return;
    Navigator.of(context).pop(_ManualEntry(server, code: code, password: _password ? _secret.text : null));
  }

  @override
  void dispose() {
    _address.dispose();
    _secret.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(t('Enter by hand'))),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          TextField(
            controller: _address,
            keyboardType: TextInputType.url,
            autocorrect: false,
            decoration: InputDecoration(labelText: t('Address'), hintText: t('e.g. 192.168.0.10:3077'), errorText: _addressError),
          ),
          const SizedBox(height: 16),
          TextField(
            controller: _secret,
            obscureText: _password,
            autocorrect: false,
            textCapitalization: _password ? TextCapitalization.none : TextCapitalization.characters,
            decoration: InputDecoration(labelText: _password ? t('Vicar password') : t('Pairing code'), hintText: _password ? null : 'ABCD-EF23', errorText: _secretError),
            onSubmitted: (_) => _next(),
          ),
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              onPressed: () => setState(() {
                _password = !_password;
                _secret.clear();
                _secretError = null;
              }),
              child: Text(_password ? t('Use a pairing code instead') : t('Use the password instead')),
            ),
          ),
          const SizedBox(height: 16),
          FilledButton(onPressed: _next, child: Text(t('Next'))),
        ],
      ),
    );
  }
}
