// The offer of a newer app, above Vicar's page and (as a card) in the settings.

import 'package:material_ui/material_ui.dart';

import 'strings.dart';
import 'update.dart';

class UpdateBanner extends StatelessWidget {
  const UpdateBanner({super.key, this.card = false});

  final bool card;

  @override
  Widget build(BuildContext context) {
    final updates = Updates.instance;
    return ListenableBuilder(
      listenable: updates,
      builder: (context, _) {
        if (!updates.offered) return const SizedBox.shrink();
        final theme = Theme.of(context);
        final progress = updates.progress;
        final line = BorderSide(color: theme.colorScheme.outline);
        final banner = Material(
          color: theme.colorScheme.surfaceContainerHigh,
          shape: card ? RoundedRectangleBorder(borderRadius: BorderRadius.circular(8), side: line) : Border(bottom: line),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 12, 10),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  progress == null
                      ? t('Version {name} of the app is here.', {'name': updates.available!.name})
                      : progress < 100
                      ? t('Downloading the update… {n} %', {'n': progress})
                      : t('Installing. Vicar closes for a moment; then open it again.'),
                  style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
                ),
                if (updates.error != null) Text(updates.error!, style: TextStyle(color: theme.colorScheme.error)),
                if (progress != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8, right: 8),
                    child: LinearProgressIndicator(value: progress < 100 ? progress / 100 : null),
                  )
                else
                  Align(
                    alignment: Alignment.centerRight,
                    child: Wrap(
                      spacing: 8,
                      children: [
                        TextButton(onPressed: updates.later, child: Text(t('Later'))),
                        FilledButton(onPressed: updates.install, child: Text(t('Update'))),
                      ],
                    ),
                  ),
              ],
            ),
          ),
        );
        return card ? Padding(padding: const EdgeInsets.only(bottom: 24), child: banner) : banner;
      },
    );
  }
}
