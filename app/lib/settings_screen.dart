// This phone's settings: what it is notified about (kept in Vicar, so the web
// UI shows the same switches), the background connection, and unpairing.

import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:permission_handler/permission_handler.dart';

import 'link.dart';
import 'net.dart';
import 'pair_screen.dart' show confirmUnencrypted;
import 'platform.dart';
import 'settings_parts.dart';
import 'strings.dart';
import 'theme.dart';
import 'update.dart';
import 'update_banner.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, required this.pairing, this.api});

  final Pairing pairing;

  /// Another way to Vicar, for tests.
  final VicarApi? api;

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late final VicarApi _api = widget.api ?? VicarApi(widget.pairing.server, token: widget.pairing.token, pin: widget.pairing.pin);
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
      if (!mounted) return;
      setState(() {
        _name = me['name'] as String?;
        _notify = (me['notify'] as Map<String, dynamic>).map((k, v) => MapEntry(k, v == true));
        _error = null;
      });
    } on VicarError catch (e) {
      if (mounted) setState(() => _error = e.message);
    }
  }

  Future<void> _refreshBackground() async {
    final bg = await NativeBridge.instance.background();
    final allowed = NativeBridge.instance.hasBackground ? await Permission.notification.isGranted : true;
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

  Future<void> _rename() async {
    final entered = await _ask(title: t('Name of this phone'), value: _name ?? '', helper: t('Vicar shows it in its list of phones.'));
    final name = entered?.trim() ?? '';
    if (name.isEmpty || name == _name) return;
    try {
      await _api.rename(name);
      if (mounted) setState(() => _name = name);
    } on VicarError catch (e) {
      _toast(t('Could not save: {error}', {'error': e.message}));
    }
  }

  /// One line to type; null when the user cancelled.
  Future<String?> _ask({required String title, required String value, String? hint, required String helper, bool address = false}) =>
      showDialog<String>(context: context, builder: (_) => _AskDialog(title: title, value: value, hint: hint, helper: helper, address: address));

  /// The same Vicar under another address (another network, a VPN, a new IP):
  /// checked with this phone's token and pinned certificate before it is kept.
  Future<void> _changeServer() async {
    final entered = await _ask(
      title: t('Vicar\'s address'),
      value: addressText(widget.pairing.server),
      hint: t('e.g. 192.168.0.10:3077'),
      helper: t('The same Vicar under another address, e.g. over your VPN.'),
      address: true,
    );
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
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(ctx).colorScheme.error, foregroundColor: Theme.of(ctx).colorScheme.surface),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(t('Unpair')),
          ),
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

  Color _stateColor(BackgroundState bg, Look c) => !bg.enabled
      ? c.faint
      : bg.state == 'connected'
      ? c.ok
      : c.warn;

  @override
  Widget build(BuildContext context) {
    final c = Look.current.value;
    final android = NativeBridge.instance.hasBackground;
    final notify = _notify;
    final bg = _bg;
    Widget toggle(String key, String label) =>
        SettingsSwitch(title: label, value: notify?[key] ?? false, onChanged: notify == null ? null : (v) => _setNotify(key, v));

    return Scaffold(
      appBar: AppBar(title: Text(t('App settings'))),
      body: ListView(
        padding: EdgeInsets.fromLTRB(16, 20, 16, 16 + MediaQuery.paddingOf(context).bottom),
        children: [
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 20),
              child: SettingsCard(
                children: [SettingsNotice(color: c.danger, icon: Icons.cloud_off, title: t('Cannot reach Vicar'), text: _error, action: t('Try again'), onAction: _load)],
              ),
            ),
          const UpdateBanner(card: true),
          SettingsGroup(
            title: t('Notifications'),
            hint: android
                ? t('A quiet connection to Vicar lets them arrive while the app is closed. Nothing else travels over it.')
                : t('On iPhone, apps cannot keep a connection in the background, so Vicar cannot notify you while it is closed.'),
            footer: android ? OutlinedButton.icon(onPressed: _test, icon: const Icon(Icons.notifications_none, size: 18), label: Text(t('Send a test'))) : null,
            children: [
              if (bg != null) ...[
                SettingsSwitch(title: t('Background connection'), text: _stateText(bg), dot: _stateColor(bg, c), value: bg.enabled, onChanged: _setBackground),
                if (bg.enabled && !_notificationsAllowed)
                  SettingsNotice(
                    color: c.danger,
                    icon: Icons.notifications_off_outlined,
                    title: t('Notifications are off for Vicar in Android\'s settings.'),
                    action: t('Allow'),
                    onAction: openAppSettings,
                  ),
                if (bg.enabled && bg.batteryOptimized)
                  SettingsNotice(
                    color: c.warn,
                    icon: Icons.battery_alert_outlined,
                    title: t('Notifications may arrive late'),
                    text: t('Android saves battery and may pause the connection. Let Vicar run in the background to avoid that.'),
                    action: t('Allow'),
                    onAction: NativeBridge.instance.requestBatteryExemption,
                  ),
                if (bg.enabled)
                  SettingsRow(
                    wide: true,
                    title: t('Check the connection every'),
                    text: t('Longer saves battery; a dead connection is noticed later.'),
                    trailing: DropdownButton<int>(
                      value: _heartbeats.contains(bg.heartbeat) ? bg.heartbeat : 240,
                      underline: const SizedBox.shrink(),
                      borderRadius: BorderRadius.circular(8),
                      dropdownColor: c.raised,
                      style: TextStyle(fontSize: 14, color: c.text),
                      items: [for (final s in _heartbeats) DropdownMenuItem(value: s, child: Text(t('{n} minutes', {'n': s ~/ 60})))],
                      onChanged: (v) async {
                        await NativeBridge.instance.setBackground(enabled: true, heartbeat: v);
                        await _refreshBackground();
                      },
                    ),
                  ),
              ],
            ],
          ),
          SettingsGroup(
            title: t('Tell me when'),
            children: [
              toggle('attention', t('An agent or Vicar needs my answer')),
              toggle('tasks', t('A task I gave is finished')),
              toggle('agents', t('Any agent finished its turn')),
              toggle('replies', t('Vicar answered')),
              toggle('whileOpen', t('Also while the app is open')),
            ],
          ),
          SettingsGroup(
            title: t('This phone'),
            children: [
              SettingsRow(
                title: t('Name'),
                text: _name ?? '…',
                trailing: TextButton(onPressed: _name == null ? null : _rename, child: Text(t('Change'))),
              ),
              SettingsRow(
                title: t('Vicar\'s address'),
                text: addressText(widget.pairing.server),
                trailing: _checking
                    ? const Padding(padding: EdgeInsets.all(14), child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)))
                    : TextButton(onPressed: _changeServer, child: Text(t('Change'))),
              ),
              if (android)
                ListenableBuilder(
                  listenable: Updates.instance,
                  builder: (context, _) {
                    final updates = Updates.instance;
                    final state = updates.available != null
                        ? t('Version {name} is available.', {'name': updates.available!.name})
                        : updates.error ?? (updates.installed == null ? null : t('This is the newest version.'));
                    return SettingsRow(
                      title: t('App version'),
                      text: [?updates.installed, ?state].join(' · '),
                      trailing: TextButton(onPressed: updates.progress != null ? null : () => updates.check(widget.pairing, force: true), child: Text(t('Check'))),
                    );
                  },
                ),
            ],
          ),
          Align(
            alignment: Alignment.centerLeft,
            child: OutlinedButton.icon(
              style: OutlinedButton.styleFrom(foregroundColor: c.danger, side: BorderSide(color: c.danger)),
              onPressed: _unpair,
              icon: const Icon(Icons.link_off, size: 18),
              label: Text(t('Unpair this phone')),
            ),
          ),
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(t('It stops getting notifications. To use Vicar here again, pair it again.'), style: TextStyle(fontSize: 13, height: 1.35, color: c.faint)),
          ),
        ],
      ),
    );
  }
}

class _AskDialog extends StatefulWidget {
  const _AskDialog({required this.title, required this.value, this.hint, required this.helper, required this.address});

  final String title;
  final String value;
  final String? hint;
  final String helper;
  final bool address;

  @override
  State<_AskDialog> createState() => _AskDialogState();
}

class _AskDialogState extends State<_AskDialog> {
  late final _field = TextEditingController(text: widget.value);

  @override
  void dispose() {
    _field.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.title),
    content: TextField(
      controller: _field,
      autofocus: true,
      keyboardType: widget.address ? TextInputType.url : TextInputType.text,
      autocorrect: !widget.address,
      decoration: InputDecoration(border: const OutlineInputBorder(), hintText: widget.hint, helperText: widget.helper, helperMaxLines: 3),
      onSubmitted: (v) => Navigator.pop(context, v),
    ),
    actions: [
      TextButton(onPressed: () => Navigator.pop(context), child: Text(t('Cancel'))),
      FilledButton(onPressed: () => Navigator.pop(context, _field.text), child: Text(t('Save'))),
    ],
  );
}
