// The app's own texts (the rest is Vicar's web UI, in Vicar's language).
// English is the key; German comes from the table below, picked by the
// phone's language.

import 'dart:ui';

bool get _german => PlatformDispatcher.instance.locale.languageCode == 'de';

/// Translate; `{name}` is filled from `params`.
String t(String text, [Map<String, Object?> params = const {}]) {
  var out = _german ? (_de[text] ?? text) : text;
  params.forEach((k, v) => out = out.replaceAll('{$k}', '$v'));
  return out;
}

const _de = <String, String>{
  'Vicar on your phone': 'Vicar auf deinem Handy',
  'Talk to your agents, answer their questions and get told when they need you or are done.':
      'Sprich mit deinen Agenten, beantworte ihre Fragen und erfahre, wenn sie dich brauchen oder fertig sind.',
  'Scan code': 'Code scannen',
  'In Vicar, open Settings → Phone app → Pair a phone and scan the code shown there.':
      'Öffne in Vicar Einstellungen → Handy-App → Handy koppeln und scanne den Code, der dort erscheint.',
  'Enter by hand': 'Von Hand eingeben',
  'Point the camera at the code in Vicar.': 'Richte die Kamera auf den Code in Vicar.',
  'This is not a Vicar pairing code.': 'Das ist kein Vicar-Kopplungscode.',
  'Address': 'Adresse',
  'e.g. 192.168.0.10:3077': 'z. B. 192.168.0.10:3077',
  'Pairing code': 'Kopplungscode',
  'or the Vicar password': 'oder das Vicar-Passwort',
  'Use the password instead': 'Stattdessen das Passwort nehmen',
  'Use a pairing code instead': 'Stattdessen einen Kopplungscode nehmen',
  'Vicar password': 'Vicar-Passwort',
  'Next': 'Weiter',
  'Pair': 'Koppeln',
  'Cancel': 'Abbrechen',
  'Pairing…': 'Wird gekoppelt…',
  'That is not an address like 192.168.0.10:3077.': 'Das ist keine Adresse wie 192.168.0.10:3077.',
  'The code has 8 letters and digits, like ABCD-EF23.': 'Der Code hat 8 Buchstaben und Ziffern, etwa ABCD-EF23.',
  'Check the certificate': 'Zertifikat prüfen',
  'Vicar uses its own certificate. Compare its fingerprint with the one in Vicar under Settings → Phone app. Pair only if they match.':
      'Vicar nutzt ein eigenes Zertifikat. Vergleiche den Fingerabdruck mit dem in Vicar unter Einstellungen → Handy-App. Koppeln nur, wenn beide gleich sind.',
  'They match': 'Stimmt überein',
  'Unencrypted connection': 'Unverschlüsselte Verbindung',
  'This Vicar runs without TLS: everything, including your password, travels unencrypted. Only continue at home or over a VPN.':
      'Dieses Vicar läuft ohne TLS: alles, auch dein Passwort, geht unverschlüsselt durchs Netz. Mach nur zu Hause oder über ein VPN weiter.',
  'Continue': 'Weiter',
  'Phone': 'Handy',
  'Settings': 'Einstellungen',
  'Reload': 'Neu laden',
  'Cannot reach Vicar': 'Vicar ist nicht erreichbar',
  'Try again': 'Nochmal versuchen',
  'Notifications': 'Benachrichtigungen',
  'Tell me when': 'Sag mir Bescheid, wenn',
  'An agent or Vicar needs my answer': 'ein Agent oder Vicar meine Antwort braucht',
  'A task I gave is finished': 'eine Aufgabe von mir fertig ist',
  'Any agent finished its turn': 'irgendein Agent fertig ist',
  'Vicar answered': 'Vicar geantwortet hat',
  'Also while the app is open': 'Auch wenn die App offen ist',
  'Background connection': 'Verbindung im Hintergrund',
  'Check the connection every': 'Verbindung prüfen alle',
  '{n} minutes': '{n} Minuten',
  'Longer saves battery; a dead connection is noticed later.':
      'Länger spart Akku; eine abgerissene Verbindung fällt später auf.',
  'Connected': 'Verbunden',
  'Connecting…': 'Verbinde…',
  'Waiting for the network…': 'Warte auf das Netz…',
  'Off': 'Aus',
  'Allow': 'Erlauben',
  'Send a test': 'Test senden',
  'Sent. It should appear in a moment.': 'Gesendet. Sie sollte gleich erscheinen.',
  'Notifications are off for Vicar in Android\'s settings.': 'Benachrichtigungen sind für Vicar in den Android-Einstellungen aus.',
  'On iPhone, apps cannot keep a connection in the background, so Vicar cannot notify you while it is closed.':
      'Auf dem iPhone darf keine App im Hintergrund verbunden bleiben, darum kann Vicar dich bei geschlossener App nicht benachrichtigen.',
  'This phone': 'Dieses Handy',
  'Name': 'Name',
  'Vicar\'s address': 'Adresse von Vicar',
  'Change': 'Ändern',
  'Save': 'Speichern',
  'The same Vicar under another address, e.g. over your VPN.': 'Dasselbe Vicar unter einer anderen Adresse, z. B. über dein VPN.',
  'Your Vicar did not answer there: {error}': 'Dein Vicar hat dort nicht geantwortet: {error}',
  'Unpair this phone': 'Dieses Handy entkoppeln',
  'Unpair this phone?': 'Dieses Handy entkoppeln?',
  'It stops getting notifications. To use Vicar here again, pair it again.':
      'Es bekommt keine Benachrichtigungen mehr. Um Vicar hier wieder zu nutzen, koppelst du es neu.',
  'Unpair': 'Entkoppeln',
  'This phone is no longer paired with Vicar.': 'Dieses Handy ist nicht mehr mit Vicar gekoppelt.',
  'Pair again': 'Neu koppeln',
  'Vicar needs the microphone to hear you.': 'Vicar braucht das Mikrofon, um dich zu hören.',
  'Pair with this Vicar?': 'Mit diesem Vicar koppeln?',
  'A link wants to pair this phone with {address}. Continue only if that is your Vicar.':
      'Ein Link möchte dieses Handy mit {address} koppeln. Fahr nur fort, wenn das dein Vicar ist.',
  'Version {name} of the app is here.': 'Version {name} der App ist da.',
  'Downloading the update… {n} %': 'Lade die Aktualisierung… {n} %',
  'Installing. Vicar closes for a moment; then open it again.': 'Wird installiert. Vicar schließt sich kurz, öffne es danach wieder.',
  'The update failed: {error}': 'Die Aktualisierung ist fehlgeschlagen: {error}',
  'Android does not let Vicar install apps yet. Tap “Update” and allow it.':
      'Android lässt Vicar noch keine Apps installieren. Tippe auf „Aktualisieren“ und erlaube es.',
  'Later': 'Später',
  'Update': 'Aktualisieren',
  'App version': 'App-Version',
  'App settings': 'App-Einstellungen',
  'Version {name} is available.': 'Version {name} ist verfügbar.',
  'Name of this phone': 'Name dieses Handys',
  'Vicar shows it in its list of phones.': 'So heißt es in Vicars Liste der Handys.',
  'A quiet connection to Vicar lets them arrive while the app is closed. Nothing else travels over it.':
      'Eine stille Verbindung zu Vicar sorgt dafür, dass sie auch bei geschlossener App ankommen. Sonst läuft nichts darüber.',
  'Notifications may arrive late': 'Benachrichtigungen kommen vielleicht verspätet',
  'Android saves battery and may pause the connection. Let Vicar run in the background to avoid that.':
      'Android spart Akku und kann die Verbindung pausieren. Lass Vicar im Hintergrund laufen, damit das nicht passiert.',
  'This is the newest version.': 'Das ist die neueste Version.',
  'Check': 'Prüfen',
  'Could not save: {error}': 'Konnte nicht speichern: {error}',
};
