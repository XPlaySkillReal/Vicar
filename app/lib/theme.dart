// The app's look: the colors of the theme Vicar's page shows (web/css/themes.css),
// so the app's own screens match it.

import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

class Look {
  const Look({
    required this.bg,
    required this.raised,
    required this.line,
    required this.lineStrong,
    required this.text,
    required this.soft,
    required this.faint,
    required this.accent,
    required this.accentInk,
    required this.danger,
    required this.ok,
    required this.warn,
  });

  final Color bg, raised, line, lineStrong, text, soft, faint, accent, accentInk, danger, ok, warn;

  Brightness get brightness => ThemeData.estimateBrightnessForColor(bg);

  /// "Neutral" in the dark, until the page has said what it shows.
  static const neutral = Look(
    bg: Color(0xFF050506),
    raised: Color(0xFF0F0F11),
    line: Color(0xFF222225),
    lineStrong: Color(0xFF313136),
    text: Color(0xFFEDEDEE),
    soft: Color(0xFFA9A9B0),
    faint: Color(0xFF85858D),
    accent: Color(0xFF5B88FF),
    accentInk: Color(0xFF05102E),
    danger: Color(0xFFF0716A),
    ok: Color(0xFF3ECF8E),
    warn: Color(0xFFF0B13C),
  );

  /// The one in use.
  static final current = ValueNotifier<Look>(neutral);

  static const _names = ['bg', 'bg-raised', 'line', 'line-strong', 'text', 'text-soft', 'text-faint', 'accent', 'accent-ink', 'danger', 'ok', 'st-blocked'];

  /// Asks the page for its colors; the browser works out light-dark() and the like.
  static final script =
      """(() => { const e = document.createElement('i'); document.body.append(e);
const c = ${jsonEncode(_names)}.map((n) => { e.style.color = 'var(--' + n + ')'; return getComputedStyle(e).color; });
e.remove(); return JSON.stringify(document.documentElement.dataset.theme ? c : []); })()""";

  /// What [script] returned; null when that is no full set of colors.
  static Look? parse(Object? result) {
    try {
      var data = result;
      // Android hands over the string as JSON once more.
      for (var i = 0; i < 2 && data is String; i++) {
        data = jsonDecode(data);
      }
      if (data is! List || data.length != _names.length) return null;
      final c = [
        for (final v in data)
          if (RegExp(r'^rgb\((\d+), (\d+), (\d+)\)$').firstMatch('$v') case final m?) Color.fromARGB(255, int.parse(m[1]!), int.parse(m[2]!), int.parse(m[3]!)),
      ];
      if (c.length != _names.length) return null;
      return Look(bg: c[0], raised: c[1], line: c[2], lineStrong: c[3], text: c[4], soft: c[5], faint: c[6], accent: c[7], accentInk: c[8], danger: c[9], ok: c[10], warn: c[11]);
    } on FormatException {
      return null;
    }
  }

  @override
  bool operator ==(Object other) => other is Look && listEquals(_all, other._all);

  @override
  int get hashCode => Object.hashAll(_all);

  List<Color> get _all => [bg, raised, line, lineStrong, text, soft, faint, accent, accentInk, danger, ok, warn];
}

ThemeData vicarTheme(Look c) {
  final scheme = ColorScheme.fromSeed(seedColor: c.accent, brightness: c.brightness).copyWith(
    primary: c.accent,
    onPrimary: c.accentInk,
    surface: c.bg,
    onSurface: c.text,
    onSurfaceVariant: c.soft,
    surfaceContainerHigh: c.raised,
    outline: c.lineStrong,
    outlineVariant: c.line,
    error: c.danger,
  );
  final shape = RoundedRectangleBorder(borderRadius: BorderRadius.circular(8));
  const label = TextStyle(fontSize: 14, fontWeight: FontWeight.w600);
  return ThemeData(
    colorScheme: scheme,
    scaffoldBackgroundColor: c.bg,
    useMaterial3: true,
    dividerTheme: DividerThemeData(color: c.line, thickness: 1, space: 1),
    appBarTheme: AppBarTheme(
      backgroundColor: c.bg,
      surfaceTintColor: Colors.transparent,
      scrolledUnderElevation: 0,
      centerTitle: false,
      titleTextStyle: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: c.text),
      systemOverlayStyle: overlayStyle(c),
      shape: Border(bottom: BorderSide(color: c.line)),
    ),
    filledButtonTheme: FilledButtonThemeData(style: FilledButton.styleFrom(shape: shape, textStyle: label)),
    outlinedButtonTheme: OutlinedButtonThemeData(style: OutlinedButton.styleFrom(shape: shape, textStyle: label, foregroundColor: c.text, side: BorderSide(color: c.lineStrong))),
    textButtonTheme: TextButtonThemeData(style: TextButton.styleFrom(shape: shape, textStyle: label)),
    dialogTheme: DialogThemeData(
      backgroundColor: c.raised,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14), side: BorderSide(color: c.lineStrong)),
      titleTextStyle: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: c.text),
    ),
    snackBarTheme: SnackBarThemeData(behavior: SnackBarBehavior.floating, backgroundColor: c.text, contentTextStyle: TextStyle(color: c.bg), shape: shape),
    switchTheme: SwitchThemeData(
      thumbColor: WidgetStateProperty.resolveWith((s) => s.contains(WidgetState.selected) ? c.accentInk : c.faint),
      trackColor: WidgetStateProperty.resolveWith((s) => s.contains(WidgetState.selected) ? c.accent : c.bg),
      trackOutlineColor: WidgetStateProperty.resolveWith((s) => s.contains(WidgetState.selected) ? c.accent : c.lineStrong),
    ),
  );
}

/// The phone's own bars, readable on the page's background.
SystemUiOverlayStyle overlayStyle(Look c) =>
    (c.brightness == Brightness.dark ? SystemUiOverlayStyle.light : SystemUiOverlayStyle.dark).copyWith(statusBarColor: Colors.transparent, systemNavigationBarColor: c.bg);

/// Vicar's icon (scripts/desktop-icon/vicar.svg): a clerical collar in a V.
class VicarMark extends StatelessWidget {
  const VicarMark({super.key, this.size = 48});

  final double size;

  @override
  Widget build(BuildContext context) => Center(child: SizedBox.square(dimension: size, child: CustomPaint(painter: _MarkPainter())));
}

class _MarkPainter extends CustomPainter {
  static const _dark = Color(0xFF1B1712);

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 512);
    const tile = Rect.fromLTWH(32, 28, 448, 448);
    const corner = Radius.circular(104);
    canvas.drawRRect(RRect.fromRectAndRadius(tile.translate(0, 10), corner), Paint()..color = const Color(0xFF96641A));
    canvas.drawRRect(
      RRect.fromRectAndRadius(tile, corner),
      Paint()..shader = const LinearGradient(begin: Alignment.topCenter, end: Alignment.bottomCenter, colors: [Color(0xFFECB955), Color(0xFFD3942F)]).createShader(tile),
    );
    canvas.drawRRect(
      RRect.fromRectAndRadius(tile.deflate(3), const Radius.circular(101)),
      Paint()
        ..color = const Color(0x38FFFFFF)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 6,
    );
    _shape(canvas, _dark, const [Offset(94, 138), Offset(178, 138), Offset(256, 318), Offset(256, 392), Offset(226, 392)]);
    _shape(canvas, const Color(0xFF3A3024), const [Offset(418, 138), Offset(334, 138), Offset(256, 318), Offset(256, 392), Offset(286, 392)]);
    _shape(canvas, _dark, const [Offset(256, 296), Offset(236, 290), Offset(236, 402), Offset(256, 402)], round: false);
    _shape(canvas, const Color(0xFFFFFAF0), const [Offset(222, 138), Offset(290, 138), Offset(268, 206), Offset(244, 206)]);
  }

  static void _shape(Canvas canvas, Color color, List<Offset> points, {bool round = true}) {
    final path = Path()..addPolygon(points, true);
    canvas.drawPath(path, Paint()..color = color);
    if (!round) return;
    canvas.drawPath(
      path,
      Paint()
        ..color = color
        ..style = PaintingStyle.stroke
        ..strokeWidth = 20
        ..strokeJoin = StrokeJoin.round,
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
