// Runs in Vicar's page before its own scripts. WebKit refuses notifications
// to a page that stores nothing on disk, so the app shows them itself
// (session.rs): the part of the Notification API that Vicar uses.
{
  const app = webkit.messageHandlers.vicarNotify;
  const shown = new Map();
  let count = 0;
  window.Notification = class {
    static permission = 'granted';
    static requestPermission = async () => 'granted';
    onclick = null;
    constructor(title, { body = '', tag } = {}) {
      this.tag = String(tag ?? `n${++count}`);
      shown.set(this.tag, this);
      app.postMessage(JSON.stringify({ tag: this.tag, title: String(title), body: String(body) }));
    }
    close() {
      if (shown.get(this.tag) !== this) return; // a newer one has its place
      shown.delete(this.tag);
      app.postMessage(JSON.stringify({ tag: this.tag }));
    }
  };
  window.vicarNotificationClicked = (tag) => shown.get(tag)?.onclick?.(new Event('click'));
}
