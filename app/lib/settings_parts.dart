// The pieces of the settings screen, after Vicar's own settings (web/css/base.css):
// a heading, a line about it, and a bordered card with rows.

import 'package:material_ui/material_ui.dart';

import 'theme.dart';

class SettingsGroup extends StatelessWidget {
  const SettingsGroup({super.key, required this.title, this.hint, required this.children, this.footer});

  final String title;
  final String? hint;
  final List<Widget> children;
  final Widget? footer;

  @override
  Widget build(BuildContext context) {
    final c = Look.current.value;
    return Padding(
      padding: const EdgeInsets.only(bottom: 28),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Semantics(header: true, child: Text(title, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: c.text))),
          if (hint != null) Padding(padding: const EdgeInsets.only(top: 2), child: Text(hint!, style: TextStyle(fontSize: 14, height: 1.4, color: c.faint))),
          if (children.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 10), child: SettingsCard(children: children)),
          if (footer != null) Padding(padding: const EdgeInsets.only(top: 10), child: footer),
        ],
      ),
    );
  }
}

class SettingsCard extends StatelessWidget {
  const SettingsCard({super.key, required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final c = Look.current.value;
    return Material(
      color: c.raised,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8), side: BorderSide(color: c.lineStrong)),
      child: Column(
        children: [
          for (final (i, child) in children.indexed) ...[if (i > 0) const Divider(), child],
        ],
      ),
    );
  }
}

/// A name, what it stands at, and what can be done about it.
class SettingsRow extends StatelessWidget {
  const SettingsRow({super.key, required this.title, this.text, this.dot, this.trailing, this.wide = false, this.onTap});

  final String title;
  final String? text;

  /// The color of a dot before [text], for a state.
  final Color? dot;
  final Widget? trailing;

  /// [trailing] takes much room: with large letters it goes below.
  final bool wide;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final c = Look.current.value;
    final below = wide && MediaQuery.textScalerOf(context).scale(10) > 13;
    return InkWell(
      onTap: onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 56),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(title, style: TextStyle(fontSize: 15, color: c.text)),
                    if (text != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Row(
                          children: [
                            if (dot != null) Container(width: 8, height: 8, margin: const EdgeInsets.only(right: 7), decoration: BoxDecoration(color: dot, shape: BoxShape.circle)),
                            Expanded(child: Text(text!, style: TextStyle(fontSize: 13, height: 1.35, color: c.faint))),
                          ],
                        ),
                      ),
                    if (below) ?trailing,
                  ],
                ),
              ),
              if (trailing != null && !below) Padding(padding: const EdgeInsets.only(left: 10), child: trailing),
            ],
          ),
        ),
      ),
    );
  }
}

/// A row that is on or off; the whole row can be tapped.
class SettingsSwitch extends StatelessWidget {
  const SettingsSwitch({super.key, required this.title, this.text, this.dot, required this.value, this.onChanged});

  final String title;
  final String? text;
  final Color? dot;
  final bool value;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) => MergeSemantics(
    child: SettingsRow(
      title: title,
      text: text,
      dot: dot,
      onTap: onChanged == null ? null : () => onChanged!(!value),
      trailing: Switch(value: value, onChanged: onChanged),
    ),
  );
}

/// Something is wrong, and what helps.
class SettingsNotice extends StatelessWidget {
  const SettingsNotice({super.key, required this.color, required this.icon, required this.title, this.text, required this.action, required this.onAction});

  final Color color;
  final IconData icon;
  final String title;
  final String? text;
  final String action;
  final VoidCallback onAction;

  @override
  Widget build(BuildContext context) {
    final c = Look.current.value;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 12, 10, 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 20, color: color),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.text)),
                if (text != null) Padding(padding: const EdgeInsets.only(top: 2), child: Text(text!, style: TextStyle(fontSize: 13, height: 1.35, color: c.soft))),
                TextButton(
                  style: TextButton.styleFrom(padding: EdgeInsets.zero, minimumSize: const Size(48, 40), alignment: Alignment.centerLeft),
                  onPressed: onAction,
                  child: Text(action),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
