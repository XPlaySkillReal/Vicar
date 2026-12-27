import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:vicar/update.dart';
import 'package:vicar/update_banner.dart';

void main() {
  Map<String, dynamic> info(Object? code) => {
    'android': true,
    'version': {'code': code, 'name': '1.3.0', 'sha256': 'ab'},
  };

  test('only a newer app is an update', () {
    expect(AppUpdate.newer(info(8), 7)?.name, '1.3.0');
    expect(AppUpdate.newer(info(7), 7), isNull);
    expect(AppUpdate.newer(info(6), 7), isNull);
  });

  test('a Vicar that names no version offers nothing', () {
    expect(AppUpdate.newer({'android': true}, 7), isNull);
    expect(AppUpdate.newer({'version': null}, 7), isNull);
    expect(AppUpdate.newer(info('8'), 7), isNull);
  });

  testWidgets('the offer shows, tells how far it is, and can be put off', (tester) async {
    final updates = Updates.instance..available = AppUpdate(name: '1.3.0', code: 8, sha256: 'ab');
    await tester.pumpWidget(const MaterialApp(home: Scaffold(body: UpdateBanner())));
    expect(find.textContaining('1.3.0'), findsOneWidget);

    updates.onProgress(40);
    await tester.pump();
    expect(find.textContaining('40 %'), findsOneWidget);
    expect(find.byType(FilledButton), findsNothing);

    updates.onFailed('HTTP 500');
    await tester.pump();
    expect(find.textContaining('HTTP 500'), findsOneWidget);
    expect(find.byType(FilledButton), findsOneWidget);

    await tester.tap(find.byType(TextButton));
    await tester.pump();
    expect(find.textContaining('1.3.0'), findsNothing);
  });
}
