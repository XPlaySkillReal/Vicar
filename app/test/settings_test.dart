// The settings screen: what it shows, and that every control still reaches
// Vicar or Android. With SHOTS=<folder> it also leaves pictures there.

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:vicar/net.dart';
import 'package:vicar/platform.dart';
import 'package:vicar/settings_screen.dart';
import 'package:vicar/theme.dart';
import 'package:vicar/update.dart';

class FakeApi extends VicarApi {
  FakeApi() : super(Uri.parse('https://192.168.0.10:3077'));

  final asked = <String>[];
  bool down = false;
  Map<String, dynamic> device = {
    'name': 'Pixel 9',
    'notify': {'attention': true, 'tasks': true, 'agents': false, 'replies': false, 'whileOpen': false},
  };

  @override
  Future<Map<String, dynamic>> request(String method, String path, {Object? body, Duration timeout = Duration.zero}) async {
    if (down) throw VicarError('Vicar did not answer in time.');
    if (method != 'GET') asked.add('$method $path ${body ?? ''}'.trim());
    if (body case {'notify': final Map<String, bool> n}) device = {...device, 'notify': {...device['notify'] as Map<String, dynamic>, ...n}};
    return {'device': device};
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final shots = Platform.environment['SHOTS'];
  final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final native = <String>[];
  var background = <String, Object?>{};
  var notifications = 1; // granted
  late FakeApi api;
  final screen = GlobalKey();

  setUpAll(() async {
    if (shots == null) return;
    final fonts = '${Platform.environment['FLUTTER_ROOT']}/bin/cache/artifacts/material_fonts';
    for (final (family, files) in [('Roboto', ['Roboto-Regular', 'Roboto-Medium', 'Roboto-Bold']), ('MaterialIcons', ['MaterialIcons-Regular'])]) {
      final loader = FontLoader(family);
      for (final f in files) {
        final file = [File('$fonts/$f.ttf'), File('$fonts/$f.otf')].firstWhere((f) => f.existsSync());
        loader.addFont(Future.value(ByteData.sublistView(file.readAsBytesSync())));
      }
      await loader.load();
    }
  });

  setUp(() {
    NativeBridge.android = true;
    native.clear();
    api = FakeApi();
    notifications = 1;
    background = {'enabled': true, 'state': 'connected', 'heartbeat': 240, 'batteryOptimized': false};
    Updates.instance
      ..installed = '1.3.0'
      ..available = null
      ..progress = null
      ..error = null;
    messenger.setMockMethodCallHandler(const MethodChannel('vicar/native'), (call) async {
      if (call.method == 'backgroundState') return background;
      // The update check asks a Vicar that is not there; its answer is set above.
      if (call.method == 'version') throw PlatformException(code: 'test');
      native.add('${call.method} ${call.arguments ?? ''}'.trim());
      return null;
    });
    messenger.setMockMethodCallHandler(const MethodChannel('flutter.baseflow.com/permissions/methods'), (call) async {
      if (call.method == 'checkPermissionStatus') return notifications;
      if (call.method == 'requestPermissions') return {for (final p in call.arguments as List) p: 1};
      return true;
    });
  });

  tearDown(() {
    NativeBridge.android = null;
    Look.current.value = Look.neutral;
  });

  Future<void> open(WidgetTester tester, {double height = 1500}) async {
    tester.view.physicalSize = Size(412 * 2, height * 2);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      RepaintBoundary(
        key: screen,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: vicarTheme(Look.current.value),
          home: SettingsScreen(pairing: Pairing(server: api.server, token: 'x'), api: api),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    Updates.instance.onFailed(''); // clears the error of the check that found no Vicar
    await tester.pump();
  }

  Future<void> shot(WidgetTester tester, String name) async {
    if (shots == null) return;
    await tester.runAsync(() async {
      final image = await (screen.currentContext!.findRenderObject()! as RenderRepaintBoundary).toImage(pixelRatio: 1.5);
      File('$shots/$name.png').writeAsBytesSync((await image.toByteData(format: ui.ImageByteFormat.png))!.buffer.asUint8List());
    });
  }

  testWidgets('every switch and button does what it says', (tester) async {
    await open(tester);
    expect(find.text('Connected'), findsOneWidget);
    expect(find.text('Pixel 9'), findsOneWidget);
    await shot(tester, 'settings');

    await tester.tap(find.text('Any agent finished its turn')); // the whole row
    await tester.pump();
    expect(api.asked.last, 'PUT /api/devices/me {notify: {agents: true}}');
    await tester.tap(find.text('Also while the app is open'));
    await tester.pump();
    expect(native, contains('setWhileOpen true'));

    await tester.tap(find.text('Send a test'));
    await tester.pump();
    expect(api.asked.last, startsWith('POST /api/notify/test'));

    await tester.tap(find.text('Background connection'));
    await tester.pump();
    expect(native.last, contains('enabled: false'));

    await tester.tap(find.byType(DropdownButton<int>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('10 minutes').last);
    await tester.pumpAndSettle();
    expect(native.last, contains('heartbeat: 600'));

    await tester.tap(find.text('Change').first);
    await tester.pumpAndSettle();
    await shot(tester, 'settings-name');
    await tester.enterText(find.byType(TextField), ' My phone ');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(api.asked.last, 'PUT /api/devices/me {name: My phone}');
    expect(find.text('My phone'), findsOneWidget);

    await tester.tap(find.text('Change').last);
    await tester.pumpAndSettle();
    expect(find.widgetWithText(TextField, '192.168.0.10:3077'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Unpair this phone'));
    await tester.pumpAndSettle();
    await shot(tester, 'settings-unpair');
    await tester.tap(find.text('Unpair'));
    await tester.pumpAndSettle();
    expect(api.asked.last, 'DELETE /api/devices/me');
    expect(native.last, 'clear');
  });

  testWidgets('it says what keeps notifications away, and offers the update', (tester) async {
    background = {'enabled': true, 'state': 'waiting', 'heartbeat': 240, 'batteryOptimized': true};
    notifications = 0;
    Look.current.value = const Look(
      bg: Color(0xFFFFFFFF), raised: Color(0xFFFFFFFF), line: Color(0xFFE4E4E7), lineStrong: Color(0xFFD2D2D7), text: Color(0xFF161618), soft: Color(0xFF55555C),
      faint: Color(0xFF6E6E76), accent: Color(0xFF2456E6), accentInk: Color(0xFFFFFFFF), danger: Color(0xFFC4302B), ok: Color(0xFF157A4A), warn: Color(0xFFA15C00),
    );
    Updates.instance.available = AppUpdate(name: '1.4.0', code: 10, sha256: 'ab');
    await open(tester);
    expect(find.text('Notifications may arrive late'), findsOneWidget);
    expect(find.text("Notifications are off for Vicar in Android's settings."), findsOneWidget);
    expect(find.text('Version 1.4.0 of the app is here.'), findsOneWidget);
    await shot(tester, 'settings-light');
    await tester.tap(find.text('Allow').last);
    await tester.pump();
    expect(native.last, 'requestBatteryExemption');
  });

  testWidgets('without Vicar it says so, and tries again', (tester) async {
    api.down = true;
    await open(tester);
    expect(find.text('Cannot reach Vicar'), findsOneWidget);
    expect(tester.widget<Switch>(find.byType(Switch).at(1)).onChanged, isNull);
    await shot(tester, 'settings-offline');
    api.down = false;
    await tester.tap(find.text('Try again'));
    await tester.pump();
    await tester.pump();
    expect(find.text('Cannot reach Vicar'), findsNothing);
    expect(find.text('Pixel 9'), findsOneWidget);
  });

  testWidgets('it holds large letters on a small phone', (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 1.6;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    background = {...background, 'batteryOptimized': true};
    await open(tester, height: 2400);
    expect(tester.takeException(), isNull);
    await shot(tester, 'settings-large');
  });

  test('the page names its colors', () {
    final dark = List.filled(12, '"rgb(5, 5, 6)"');
    expect(Look.parse('[${dark.join(',')}]')?.bg, const Color(0xFF050506));
    expect(Look.parse('"[${dark.join(',').replaceAll('"', r'\"')}]"')?.brightness, Brightness.dark, reason: 'Android quotes it once more');
    expect(Look.parse('[]'), isNull);
    expect(Look.parse('[${[...dark.skip(1), '"rgba(1, 2, 3, 0.5)"'].join(',')}]'), isNull);
    expect(Look.parse('nonsense'), isNull);
    expect(Look.parse(null), isNull);
  });
}
