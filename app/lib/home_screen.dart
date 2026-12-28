// Vicar itself: the web UI in a web view, through the app's proxy (proxy.dart).

import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import 'package:webview_flutter_wkwebview/webview_flutter_wkwebview.dart';

import 'link.dart';
import 'net.dart';
import 'platform.dart';
import 'proxy.dart';
import 'settings_screen.dart';
import 'strings.dart';
import 'theme.dart';
import 'update.dart';
import 'update_banner.dart';

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key, required this.pairing, required this.onUnpaired, required this.onChanged});

  final Pairing pairing;

  /// The same pairing under a new address (changed in the settings).
  final void Function(Pairing) onChanged;
  final VoidCallback onUnpaired;

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> with WidgetsBindingObserver {
  VicarProxy? _proxy;
  WebViewController? _web;
  String? _error;
  bool _unpaired = false;
  bool _loading = true;
  StreamSubscription<void>? _intents;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _intents = NativeBridge.instance.intents.listen((_) => _openPending());
    _start();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _intents?.cancel();
    _proxy?.stop();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _resumed();
  }

  Future<void> _resumed() async {
    if (_proxy != null && await _proxy!.revive()) await _reload();
    await _openPending();
    await Updates.instance.resumed();
    if (await _checkPaired()) await Updates.instance.check(widget.pairing);
  }

  Future<void> _start() async {
    setState(() {
      _error = null;
      _loading = true;
    });
    final p = widget.pairing;
    if (!await _checkPaired()) return;
    unawaited(Updates.instance.check(widget.pairing));
    final proxy = VicarProxy(upstream: p.server, token: p.token, pin: p.pin);
    await proxy.start();
    _proxy = proxy;
    // iOS: play Vicar's spoken replies inline and without a tap first.
    final params = WebViewPlatform.instance is WebKitWebViewPlatform
        ? WebKitWebViewControllerCreationParams(allowsInlineMediaPlayback: true, mediaTypesRequiringUserAction: const <PlaybackMediaTypes>{})
        : const PlatformWebViewControllerCreationParams();
    final web = WebViewController.fromPlatformCreationParams(params, onPermissionRequest: _onPermission);
    await web.setJavaScriptMode(JavaScriptMode.unrestricted);
    await web.setBackgroundColor(Look.current.value.bg);
    final ua = await web.getUserAgent();
    await web.setUserAgent('${ua ?? ''} ${await _appName()}');
    if (web.platform is AndroidWebViewController) {
      final android = web.platform as AndroidWebViewController;
      // Vicar speaks its replies without a tap first.
      await android.setMediaPlaybackRequiresUserGesture(false);
      // Attaching files: Android web views open no picker of their own (iOS does).
      await android.setOnShowFileSelector(_pickFiles);
    }
    await web.setNavigationDelegate(
      NavigationDelegate(
        onNavigationRequest: _onNavigation,
        onPageFinished: (_) {
          if (!mounted) return;
          setState(() => _loading = false);
          _takeLook();
          _checkPaired(); // the page reloads itself when Vicar signs it out
        },
        // The proxy answers for a Vicar it cannot reach: its message is no page.
        onHttpError: (e) {
          final path = (e.request?.uri ?? e.response?.uri)?.path;
          if (mounted && e.response?.statusCode == 502 && (path == '/' || path == '')) setState(() => _error = proxy.lastError ?? 'HTTP 502');
        },
        onWebResourceError: (e) {
          if (e.isForMainFrame ?? true) setState(() => _error = e.description);
        },
      ),
    );
    final open = await NativeBridge.instance.takeOpen();
    await web.loadRequest(proxy.entry(open ?? ''));
    setState(() => _web = web);
  }

  /// How the page knows the app (web/js/phone-app.js): with its version it
  /// offers the update itself.
  static Future<String> _appName() async {
    if (Platform.isIOS) return 'VicarApp/1.0 (ios)';
    final v = await NativeBridge.instance.version();
    return 'VicarApp/${v.name}+${v.code} (android)';
  }

  Future<void> _update() async {
    final message = await Updates.instance.checkAndInstall(widget.pairing);
    if (message != null && mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
  }

  /// The system picker for a page's file input; the web view reads the files it returns.
  Future<List<String>> _pickFiles(FileSelectorParams params) async {
    try {
      final files = await FilePicker.pickFiles();
      final uris = files.map((f) => f.uri.toString()).toList();
      return params.mode == FileSelectorMode.openMultiple ? uris : uris.take(1).toList();
    } catch (_) {
      return const [];
    }
  }

  /// False (and the "no longer paired" screen) when Vicar no longer knows this phone.
  Future<bool> _checkPaired() async {
    final api = VicarApi(widget.pairing.server, token: widget.pairing.token, pin: widget.pairing.pin);
    try {
      await api.me();
      return true;
    } on VicarError catch (e) {
      if (e.unauthorized) {
        if (mounted) setState(() => _unpaired = true);
        return false;
      }
      // Not reachable right now: the web view shows that itself.
      return true;
    } finally {
      api.close();
    }
  }

  NavigationDecision _onNavigation(NavigationRequest request) {
    final uri = Uri.tryParse(request.url);
    if (uri == null) return NavigationDecision.prevent;
    if (uri.scheme == 'vicar-app') {
      if (uri.host == 'settings') _openSettings();
      if (uri.host == 'update') _update();
      return NavigationDecision.prevent;
    }
    if (uri.host == '127.0.0.1' && uri.port == _proxy?.port) return NavigationDecision.navigate;
    if (uri.scheme == 'about' || uri.scheme == 'blob' || uri.scheme == 'data') return NavigationDecision.navigate;
    // Links out of Vicar open in the browser. Agents write them, so no scheme
    // that makes another app do something.
    if (opensOutside(uri)) launchUrl(uri, mode: LaunchMode.externalApplication);
    return NavigationDecision.prevent;
  }

  Future<void> _onPermission(WebViewPermissionRequest request) async {
    if (request.types.contains(WebViewPermissionResourceType.microphone)) {
      final status = await Permission.microphone.request();
      if (!status.isGranted) {
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(t('Vicar needs the microphone to hear you.'))));
        return request.deny();
      }
      return request.grant();
    }
    return request.deny();
  }

  Future<void> _openPending() async {
    final open = await NativeBridge.instance.takeOpen();
    if (open == null || _web == null) return;
    // Only Vicar's own views ("#/…").
    if (!RegExp(r'^#/[\w%/:.\-]*$').hasMatch(open)) return;
    await _web!.runJavaScript('location.hash = ${_jsString(open)}');
  }

  /// The app's own screens take the colors of Vicar's page.
  Future<void> _takeLook() async {
    try {
      final look = Look.parse(await _web?.runJavaScriptReturningResult(Look.script).timeout(const Duration(seconds: 1)));
      if (look == null || look == Look.current.value) return;
      Look.current.value = look;
      await _web?.setBackgroundColor(look.bg);
    } catch (_) {
      // No page right now: the colors stay as they are.
    }
  }

  Future<void> _openSettings() async {
    await _takeLook();
    if (!mounted) return;
    final result = await Navigator.of(context).push<Object?>(MaterialPageRoute(builder: (_) => SettingsScreen(pairing: widget.pairing)));
    if (result == true) widget.onUnpaired();
    if (result is Pairing) widget.onChanged(result);
  }

  Future<void> _unpairLocally() async {
    await NativeBridge.instance.clear();
    widget.onUnpaired();
  }

  @override
  Widget build(BuildContext context) {
    if (_unpaired) {
      return Scaffold(
        body: _Message(
          icon: Icons.link_off,
          text: t('This phone is no longer paired with Vicar.'),
          action: FilledButton(onPressed: _unpairLocally, child: Text(t('Pair again'))),
        ),
      );
    }
    final web = _web;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop) return;
        if (web != null && await web.canGoBack()) {
          await web.goBack();
        } else {
          await SystemNavigator.pop();
        }
      },
      child: AnnotatedRegion(
        value: overlayStyle(Look.current.value),
        child: Scaffold(
        body: SafeArea(
          child: Column(
            children: [
              const UpdateBanner(),
              Expanded(child: Stack(
            children: [
              if (web != null) WebViewWidget(controller: web),
              if (_loading && _error == null) const Center(child: CircularProgressIndicator()),
              if (_error != null)
                Container(
                  color: Theme.of(context).colorScheme.surface,
                  child: _Message(
                    icon: Icons.cloud_off,
                    title: t('Cannot reach Vicar'),
                    text: '${widget.pairing.server.host}: $_error',
                    action: Wrap(
                      spacing: 12,
                      children: [
                        FilledButton(onPressed: () => _proxy == null ? _start() : _reload(), child: Text(t('Try again'))),
                        OutlinedButton(onPressed: _openSettings, child: Text(t('Settings'))),
                      ],
                    ),
                  ),
                ),
            ],
          )),
            ],
          ),
        ),
      ),
      ),
    );
  }

  Future<void> _reload() async {
    setState(() {
      _error = null;
      _loading = true;
    });
    await _web?.loadRequest(_proxy!.entry());
  }
}

class _Message extends StatelessWidget {
  const _Message({required this.icon, required this.text, this.title, this.action});

  final IconData icon;
  final String? title;
  final String text;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 48, color: theme.colorScheme.primary),
            const SizedBox(height: 16),
            if (title != null) Text(title!, style: theme.textTheme.titleLarge, textAlign: TextAlign.center),
            if (title != null) const SizedBox(height: 8),
            Text(text, textAlign: TextAlign.center),
            if (action != null) ...[const SizedBox(height: 24), action!],
          ],
        ),
      ),
    );
  }
}

String _jsString(String s) => "'${s.replaceAll(r'\', r'\\').replaceAll("'", r"\'")}'";
