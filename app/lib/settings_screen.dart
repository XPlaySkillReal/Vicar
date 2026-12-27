// This phone's settings: what it is notified about (kept in Vicar, so the web
// UI shows the same switches), the background connection, and unpairing.

import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:permission_handler/permission_handler.dart';

import 'link.dart';
import 'net.dart';
import 'pair_screen.dart' show confirmUnencrypted;
import 'platform.dart';
import 'strings.dart';
import 'update.dart';
import 'update_banner.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, required this.pairing});

  final Pairing pairing;

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late final VicarApi _api = VicarApi(widget.pairing.server, token: widget.pairing.token, pin: widget.pairing.pin);
  Map<String, bool>? _notify;
  String? _name;
  String? _error;
  BackgroundState? _bg;
  bool _notificationsAllowed = true;
  bool _checking = false;
  Timer? _poll;

  static const _heartbeats = [120, 240, 600, 900];

  @override
  void initState() {
    super.initState();
    _load();
    _refreshBackground();
    Updates.instance.check(widget.pairing, force: true);
    _poll = Timer.periodic(const Duration(seconds: 2), (_) => _refreshBackground());
  }

  @override
  void dispose() {
    _poll?.cancel();
    _api.close();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final me = await _api.me();
      setState(() {
        _name = me['name'] as String?;
        _notify = (me['notify'] as Map<String, dynamic>).map((k, v) => MapEntry(k, v == true));
        _error = null;
      });
    } on VicarError catch (e) {
      setState(() => _error = e.message);
    }
  }

  Future<void> _refreshBackground() async {
    final bg = await NativeBridge.instance.background();
    final allowed = Platform.isAndroid ? await Permission.notification.isGranted : true;
    if (mounted) {
      setState(() {
        _bg = bg;
        _notificationsAllowed = allowed;
      });
    }
  }

  Future<void> _setNotify(String key, bool value) async {
    final before = _notify;
    setState(() => _notify = {...?_notify, key: value});
    try {
      final device = await _api.setNotify({key: value});
      if (key == 'whileOpen') await NativeBridge.instance.setWhileOpen(value);
      setState(() => _notify = (device['notify'] as Map<String, dynamic>).map((k, v) => MapEntry(k, v == true)));
    } on VicarError catch (e) {
      setState(() => _notify = before);
      _toast(t('Could not save: {error}', {'error': e.message}));
    }
  }

  Future<void> _setBackground(bool enabled) async {
    if (enabled) await Permission.notification.request();
    await NativeBridge.instance.setBackground(enabled: enabled);
    await _refreshBackground();
  }

  Future<void> _test() async {
    try {
      await _api.sendTest();
      _toast(t('Sent. It should appear in a moment.'));
    } on VicarError catch (e) {
      _toast(e.message);
    }
  }

  Future<void> _rename(String name) async {
    if (name.trim().isEmpty || name == _name) return;
    try {
      await _api.rename(name.trim());
      setState(() => _name = name.trim());
    } on VicarError catch (e) {
      _toast(t('Could not save: {error}', {'error': e.message}));
    }
  }

  /// The same Vicar under another address (another network, a VPN, a new IP):
  /// checked with this phone's token and pinned certificate before it is kept.
  Future<void> _changeServer() async {
    final field = TextEditingController(text: addressText(widget.pairing.server));
    final entered = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Vicar\'s address')),
        content: TextField(
          controller: field,
          autofocus: true,
          keyboardType: TextInputType.url,
          autocorrect: false,
          decoration: InputDecoration(hintText: t('e.g. 192.168.0.10:3077'), helperText: t('The same Vicar under another address, e.g. over your VPN.'), helperMaxLines: 3),
          onSubmitted: (v) => Navigator.pop(ctx, v),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: Text(t('Cancel'))),
          FilledButton(onPressed: () => Navigator.pop(ctx, field.text), child: Text(t('Save'))),
        ],
      ),
    );
    field.dispose();
    if (entered == null) return;
    final server = normalizeAddress(entered);
    if (server == null) return _toast(t('That is not an address like 192.168.0.10:3077.'));
    if (server == widget.pairing.server) return;
    // The phone's token would travel in the open.
    if (server.scheme == 'http' && widget.pairing.server.scheme == 'https' && (!mounted || !await confirmUnencrypted(context))) return;
    setState(() => _checking = true);
    final api = VicarApi(server, token: widget.pairing.token, pin: widget.pairing.pin);
    try {
      await api.me();
    } on VicarError catch (e) {
      _toast(t('Your Vicar did not answer there: {error}', {'error': e.message}));
      return;
    } finally {
      api.close();
      if (mounted) setState(() => _checking = false);
    }
    final next = Pairing(server: server, token: widget.pairing.token, pin: widget.pairing.pin, deviceId: widget.pairing.deviceId);
    await NativeBridge.instance.save(next);
    if (mounted) Navigator.of(context).pop(next);
  }

  Future<void> _unpair() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Unpair this phone?')),
        content: Text(t('It stops getting notifications. To use Vicar here again, pair it again.')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(t('Cancel'))),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(t('Unpair'))),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await _api.unpair();
    } on VicarError {
      // Unreachable or already gone: forget it here anyway.
    }
    await NativeBridge.instance.clear();
    if (mounted) Navigator.of(context).pop(true);
  }

  void _toast(String text) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  String _stateText(BackgroundState bg) {
    if (!bg.enabled) return t('Off');
    return switch (bg.state) {
      'connected' => t('Connected'),
      'connecting' => t('Connecting…'),
      _ => bg.error != null ? '${t('Waiting for the network…')} (${bg.error})' : t('Waiting for the network…'),
    };
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final notify = _notify;
    final bg = _bg;
    Widget toggle(String key, String label) => SwitchListTile(
          title: Text(label),
          value: notify?[key] ?? false,
          onChanged: notify == null ? null : (v) => _setNotify(key, v),
        );
    Widget heading(String text) => Padding(
          padding: const EdgeInsets.fromLTRB(16, 24, 16, 4),
          child: Text(text, style: theme.textTheme.titleSmall?.copyWith(color: theme.colorScheme.primary)),
        );

    return Scaffold(
      appBar: AppBar(title: Text(t('Settings'))),
      body: ListView(
        children: [
          if (_error != null)
            Padding(padding: const EdgeInsets.all(16), child: Text(_error!, style: TextStyle(color: theme.colorScheme.error))),
          heading(t('Notifications')),
          if (!Platform.isAndroid)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Text(t('On iPhone, apps cannot keep a connection in the background, so Vicar cannot notify you while it is closed.')),
            ),
          if (bg != null) ...[
            SwitchListTile(
              title: Text(t('Background connection')),
              subtitle: Text('${_stateText(bg)}\n${t('Keeps a quiet connection to Vicar so notifications arrive while the app is closed. Only notifications travel over it.')}'),
              isThreeLine: true,
              value: bg.enabled,
              onChanged: _setBackground,
            ),
            if (bg.enabled && !_notificationsAllowed)
              ListTile(
                leading: Icon(Icons.notifications_off, color: theme.colorScheme.error),
                title: Text(t('Notifications are off for Vicar in Android\'s settings.')),
                trailing: TextButton(onPressed: () => openAppSettings(), child: Text(t('Allow'))),
              ),
            if (bg.enabled && bg.batteryOptimized)
              ListTile(
                leading: const Icon(Icons.battery_alert),
                title: Text(t('Battery optimization is on for Vicar')),
                subtitle: Text(t('Android may then pause the connection for long stretches. Allow Vicar to run in the background for notifications that arrive on time.')),
                trailing: TextButton(onPressed: NativeBridge.instance.requestBatteryExemption, child: Text(t('Allow'))),
              ),
            if (bg.enabled)
              ListTile(
                title: Text(t('Check the connection every')),
                subtitle: Text(t('Longer saves battery; a dead connection is noticed later.')),
                trailing: DropdownButton<int>(
                  value: _heartbeats.contains(bg.heartbeat) ? bg.heartbeat : 240,
                  items: [for (final s in _heartbeats) DropdownMenuItem(value: s, child: Text(t('{n} minutes', {'n': s ~/ 60})))],
                  onChanged: (v) async {
                    await NativeBridge.instance.setBackground(enabled: true, heartbeat: v);
                    await _refreshBackground();
                  },
                ),
              ),
          ],
          heading(t('Tell me when')),
          toggle('attention', t('An agent or Vicar needs my answer')),
          toggle('tasks', t('A task I gave is finished')),
          toggle('agents', t('Any agent finished its turn')),
          toggle('replies', t('Vicar answered')),
          toggle('whileOpen', t('Also while the app is open')),
          if (Platform.isAndroid)
            Padding(
              padding: const EdgeInsets.all(16),
              child: OutlinedButton.icon(onPressed: _test, icon: const Icon(Icons.notifications_active), label: Text(t('Send a test'))),
            ),
          heading(t('This phone')),
          ListTile(
            title: TextFormField(
              key: ValueKey(_name),
              initialValue: _name,
              decoration: InputDecoration(labelText: t('Name')),
              onFieldSubmitted: _rename,
            ),
          ),
          ListTile(
            leading: const Icon(Icons.dns_outlined),
            title: Text(t('Vicar\'s address')),
            subtitle: Text(addressText(widget.pairing.server)),
            trailing: _checking
                ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))
                : TextButton(onPressed: _changeServer, child: Text(t('Change'))),
          ),
          if (Platform.isAndroid)
            ListenableBuilder(
              listenable: Updates.instance,
              builder: (context, _) {
                final updates = Updates.instance;
                return Column(
                  children: [
                    ListTile(
                      leading: const Icon(Icons.system_update),
                      title: Text(t('App version')),
                      subtitle: Text([
                        ?updates.installed,
                        if (updates.available == null) updates.error ?? t('This is the newest version.'),
                      ].join('\n')),
                      trailing: TextButton(
                        onPressed: () => updates.check(widget.pairing, force: true),
                        child: Text(t('Check')),
                      ),
                    ),
                    const UpdateBanner(),
                  ],
                );
              },
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
            child: OutlinedButton.icon(
              onPressed: _unpair,
              icon: Icon(Icons.link_off, color: theme.colorScheme.error),
              label: Text(t('Unpair this phone'), style: TextStyle(color: theme.colorScheme.error)),
            ),
          ),
        ],
      ),
    );
  }
}
