// Vicar's look on the phone: the web UI's "Vestry" colors (warm dark, brass).

import 'package:material_ui/material_ui.dart';

const vicarBackground = Color(0xFF15130F);
const vicarBrass = Color(0xFFD9A54A);

ThemeData vicarTheme() {
  final scheme = ColorScheme.fromSeed(seedColor: vicarBrass, brightness: Brightness.dark).copyWith(
    primary: vicarBrass,
    onPrimary: vicarBackground,
    surface: vicarBackground,
  );
  return ThemeData(colorScheme: scheme, scaffoldBackgroundColor: vicarBackground, useMaterial3: true);
}

/// The V from Vicar's icon.
class VicarMark extends StatelessWidget {
  const VicarMark({super.key, this.size = 48});

  final double size;

  @override
  Widget build(BuildContext context) => Center(child: SizedBox.square(dimension: size, child: CustomPaint(painter: _MarkPainter())));
}

class _MarkPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final s = size.width / 32;
    canvas.drawRRect(RRect.fromRectAndRadius(Offset.zero & size, Radius.circular(7 * s)), Paint()..color = const Color(0xFF221E17));
    final path = Path()
      ..moveTo(8 * s, 9 * s)
      ..lineTo(16 * s, 24 * s)
      ..lineTo(24 * s, 9 * s);
    canvas.drawPath(
      path,
      Paint()
        ..color = vicarBrass
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3.2 * s
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round,
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
