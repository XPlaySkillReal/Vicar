// The Vicar app: pair once with your Vicar, then use it like the web UI, with
// notifications when an agent needs you or a task is done (Android).

import 'package:material_ui/material_ui.dart';

import 'home_screen.dart';
import 'link.dart';
import 'pair_screen.dart';
import 'platform.dart';
import 'theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  NativeBridge.instance.init();
  runApp(const VicarApp());
}

class VicarApp extends StatefulWidget {
  const VicarApp({super.key});

  @override
  State<VicarApp> createState() => _VicarAppState();
}

class _VicarAppState extends State<VicarApp> {
  bool _ready = false;
  Pairing? _pairing;
  PairingLink? _link;

  @override
  void initState() {
    super.initState();
    _load();
    NativeBridge.instance.intents.listen((_) async {
      // A vicar://pair link while the app runs unpaired.
      if (_pairing != null) return;
      final link = PairingLink.parse(await NativeBridge.instance.takeLink() ?? '');
      if (link != null) setState(() => _link = link);
    });
  }

  Future<void> _load() async {
    final pairing = await NativeBridge.instance.load();
    final link = pairing == null ? PairingLink.parse(await NativeBridge.instance.takeLink() ?? '') : null;
    setState(() {
      _pairing = pairing;
      _link = link;
      _ready = true;
    });
  }

  @override
  Widget build(BuildContext context) {
    final pairing = _pairing;
    return ValueListenableBuilder(
      valueListenable: Look.current,
      builder: (context, look, home) => MaterialApp(
      title: 'Vicar',
      debugShowCheckedModeBanner: false,
      theme: vicarTheme(look),
      home: home,
      ),
      child: !_ready
          ? const Scaffold(body: Center(child: VicarMark(size: 64)))
          : pairing == null
          ? PairScreen(key: ValueKey(_link), link: _link, onPaired: (p) => setState(() => _pairing = p))
          : HomeScreen(
              key: ValueKey('${pairing.token}@${pairing.server}'),
              pairing: pairing,
              onChanged: (p) => setState(() => _pairing = p),
              onUnpaired: () => setState(() {
                _pairing = null;
                _link = null;
              }),
            ),
    );
  }
}
