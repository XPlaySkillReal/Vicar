//! An unlocked session: the web view with Vicar's page. WebKit keeps all of
//! it in memory only; `save` puts what should last into the vault.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::{Rc, Weak};
use std::time::Duration;

use gtk::prelude::*;
use gtk::{gio, glib};
use javascriptcore::ValueExt;
use webkit2gtk::*;
// Both globs have a SettingsExt; WebKit's is the one meant here.
use webkit2gtk::SettingsExt;
use zeroize::Zeroizing;

use crate::tr;
use crate::update;
use crate::vault::{State, Vault};

/// Marks that the page's storage has been filled from the vault.
const RESTORED: &str = "vicar-desktop.restored";

/// The message handler `notify.js` talks to.
const NOTIFY: &str = "vicarNotify";
/// The message handler behind `window.vicarDesktop.update()`.
const UPDATE: &str = "vicarUpdate";
/// The one behind `window.vicarDesktop.pair()` and `.signIn()`.
const SIGN_IN: &str = "vicarSignIn";
/// The app action a click on a notification runs, with its tag.
pub const NOTE_ACTION: &str = "open-notification";

pub struct Session {
    pub view: WebView,
    context: WebContext,
    home: Origin,
    pin: Option<gio::TlsCertificate>,
    vault: Vault,
    /// As last saved.
    state: RefCell<State>,
    saving: Cell<bool>,
    last_input: Cell<Duration>,
    /// Vicar is not in the window: not opened yet, or a message in its place.
    failed: Cell<bool>,
    /// Tags of the notifications on the desktop.
    notes: RefCell<HashSet<String>>,
    ended: Cell<bool>,
    updating: Cell<bool>,
    /// A token or a session is being fetched.
    signing_in: Cell<bool>,
    network_watch: RefCell<Option<glib::SignalHandlerId>>,
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(id) = self.network_watch.take() {
            gio::NetworkMonitor::default().disconnect(id);
        }
    }
}

impl Session {
    pub fn new(vault: Vault, state: State, home: Origin) -> Result<Rc<Session>, String> {
        let pin = match &state.cert {
            Some(pem) => Some(gio::TlsCertificate::from_pem(pem).map_err(|e| format!("cert.pem: {e}"))?),
            None => None,
        };
        let context = web_context();
        if let Some(cert) = &pin {
            context.allow_tls_certificate_for_host(cert, &home.host);
        }
        let view = web_view(&context, &state, &home);
        let session = Rc::new(Session {
            view,
            context,
            home,
            pin,
            vault,
            state: RefCell::new(state),
            saving: Cell::new(false),
            last_input: Cell::new(now()),
            failed: Cell::new(true),
            notes: RefCell::default(),
            ended: Cell::new(false),
            updating: Cell::new(false),
            signing_in: Cell::new(false),
            network_watch: RefCell::default(),
        });
        session.connect();
        Ok(session)
    }

    fn connect(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        let on = move |f: fn(&Rc<Session>)| {
            let weak: Weak<Session> = weak.clone();
            move || {
                if let Some(s) = weak.upgrade() {
                    f(&s)
                }
            }
        };
        if let Some(content) = self.view.user_content_manager() {
            let weak = Rc::downgrade(self);
            content.connect_script_message_received(Some(NOTIFY), move |_, message| {
                if let (Some(s), Some(value)) = (weak.upgrade(), message.js_value()) {
                    s.notify(&value.to_string());
                }
            });
            content.register_script_message_handler(NOTIFY);
            let update = on(|s| s.update());
            content.connect_script_message_received(Some(UPDATE), move |_, _| update());
            content.register_script_message_handler(UPDATE);
            let (pair, renew) = (on(|s| s.pair()), on(|s| s.sign_in()));
            content.connect_script_message_received(Some(SIGN_IN), move |_, message| {
                match message.js_value().map(|v| v.to_string()).as_deref() {
                    Some("pair") => pair(),
                    _ => renew(),
                }
            });
            content.register_script_message_handler(SIGN_IN);
        }
        let input = on(|s| s.last_input.set(now()));
        self.view.connect_event(move |_, event| {
            use gtk::gdk::EventType::*;
            if matches!(event.event_type(), KeyPress | ButtonPress | MotionNotify | Scroll | TouchBegin) {
                input();
            }
            glib::Propagation::Proceed
        });
        let unreachable = on(|s| s.retry_later());
        let weak = Rc::downgrade(self);
        self.view.connect_load_failed(move |_, _, _, error| {
            // Not failures: a load replaced by another one, or turned into a download.
            if error.matches(NetworkError::Cancelled) || error.matches(PolicyError::FrameLoadInterruptedByPolicyChange) {
                return false;
            }
            if let Some(s) = weak.upgrade() {
                s.message(unreachable_text(), error.message());
            }
            unreachable();
            true
        });
        let wrong = on(|s| s.wrong_certificate());
        self.view.connect_load_failed_with_tls_errors(move |_, _, _, _| {
            wrong();
            true
        });
        // The pin also holds against a certificate the PC would trust.
        let check = on(|s| {
            if let (Some(pin), Some((cert, _))) = (&s.pin, s.view.tls_info()) {
                if !cert.is_same(pin) {
                    s.wrong_certificate();
                }
            }
        });
        self.view.connect_load_changed(move |_, event| {
            if event == LoadEvent::Committed {
                check();
            }
        });
        // Later requests and the socket do not commit a load: in another
        // network, look again whether this is still Vicar.
        let weak = Rc::downgrade(self);
        let monitor = gio::NetworkMonitor::default();
        let watch = monitor.connect_network_changed(move |_, up| {
            let Some(s) = weak.upgrade().filter(|s| up && !s.ended.get()) else { return };
            glib::spawn_future_local(async move {
                if let Some(pin) = &s.pin {
                    if let Ok(false) = s.home.presents(pin).await {
                        s.wrong_certificate();
                    }
                }
            });
        });
        self.network_watch.replace(Some(watch));
        let reload = on(|s| s.retry_later());
        self.view.connect_web_process_terminated(move |_, _| reload());
    }

    /// A message of `notify.js`: show this notification, or without a title, take it back.
    fn notify(&self, message: &str) {
        #[derive(serde::Deserialize)]
        struct Note {
            tag: String,
            title: Option<String>,
            #[serde(default)]
            body: String,
        }
        let (Ok(note), Some(app)) = (serde_json::from_str::<Note>(message), gio::Application::default()) else { return };
        if let Some(title) = note.title.filter(|_| !self.ended.get()) {
            let shown = gio::Notification::new(&title);
            shown.set_body(Some(&note.body));
            shown.set_default_action_and_target_value(&format!("app.{NOTE_ACTION}"), Some(&note.tag.to_variant()));
            app.send_notification(Some(&note.tag), &shown);
            self.notes.borrow_mut().insert(note.tag);
        } else if self.notes.borrow_mut().remove(&note.tag) {
            app.withdraw_notification(&note.tag);
        }
    }

    /// The page then opens what the notification was about.
    pub fn notification_clicked(&self, tag: &str) {
        let script = format!("window.vicarNotificationClicked?.({})", json(tag));
        self.view.evaluate_javascript(&script, None, None, gio::Cancellable::NONE, |_| {});
    }

    /// The page asks for the update. It cannot say from where or to what: the
    /// app only takes a newer version of itself from its own Vicar.
    fn update(self: &Rc<Self>) {
        if self.ended.get() || self.updating.replace(true) {
            return;
        }
        let session = self.clone();
        glib::spawn_future_local(async move {
            let done = session.fetch_and_install().await;
            session.updating.set(false);
            if session.ended.get() {
                return; // locked in the meantime
            }
            match done {
                // Closing saves first; main() then starts the new program.
                Ok(()) => {
                    update::restart_after_exit(session.vault.key());
                    if let Some(window) = session.view.toplevel().and_downcast::<gtk::Window>() {
                        window.close();
                    }
                }
                Err(text) => {
                    let script = format!("window.vicarDesktop?.onfailed?.({})", json(&text));
                    session.view.evaluate_javascript(&script, None, None, gio::Cancellable::NONE, |_| {});
                }
            }
        });
    }

    /// You signed in on the page: from now on the app can do it. Vicar gives it
    /// a token of its own, which goes into the vault; the page never sees it.
    fn pair(self: &Rc<Self>) {
        if self.ended.get() || self.signing_in.replace(true) {
            return;
        }
        let session = self.clone();
        glib::spawn_future_local(async move {
            if let Err(e) = session.fetch_token().await {
                eprintln!("vicar-desktop: cannot stay signed in: {e}");
            }
            session.signing_in.set(false);
        });
    }

    async fn fetch_token(&self) -> Result<(), String> {
        #[derive(serde::Deserialize)]
        struct Paired {
            token: String,
        }
        self.check_pin().await?;
        let cookies = self.cookies().await?;
        let name = format!(r#"{{"name":{}}}"#, json(&glib::host_name()));
        let url = format!("{}/api/desktop/pair", self.home);
        let (body, _) = update::ask(&http(), "POST", &url, ("Cookie", &cookies), Some(name), self.pin.as_ref()).await?;
        let paired: Paired = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
        self.keep_token(paired.token)
    }

    fn keep_token(&self, token: String) -> Result<(), String> {
        let mut state = self.state.borrow().clone();
        state.token = token;
        let saved = self.vault.save(&state).map_err(|e| format!("{e:?}"));
        self.state.replace(state);
        saved
    }

    /// The page is signed out: Vicar was restarted, or the session is too old.
    /// The token gets a new one, and the page hears whether that worked.
    fn sign_in(self: &Rc<Self>) {
        if self.ended.get() || self.signing_in.replace(true) {
            return;
        }
        let session = self.clone();
        glib::spawn_future_local(async move {
            let done = session.fetch_session().await;
            session.signing_in.set(false);
            if session.ended.get() {
                return;
            }
            if let Err(e) = &done {
                eprintln!("vicar-desktop: cannot sign in: {e}");
                // Taken back in Vicar: no use for it any more.
                if e == update::SIGNED_OUT {
                    let _ = session.keep_token(String::new());
                }
            }
            let script = format!("window.vicarDesktop?.onsignin?.({})", done.is_ok());
            session.view.evaluate_javascript(&script, None, None, gio::Cancellable::NONE, |_| {});
        });
    }

    async fn fetch_session(&self) -> Result<(), String> {
        let who = Zeroizing::new(format!("Bearer {}", self.state.borrow().token));
        if who.len() == "Bearer ".len() {
            return Err("no token yet".into());
        }
        self.check_pin().await?;
        let url = format!("{}/api/desktop/session", self.home);
        let (_, cookies) = update::ask(&http(), "POST", &url, ("Authorization", &who), Some("{}".into()), self.pin.as_ref()).await?;
        self.put_cookies(&cookies).await;
        Ok(())
    }

    async fn put_cookies(&self, lines: &[String]) {
        let home = glib::Uri::parse(&self.home.to_string(), glib::UriFlags::NONE).ok();
        let Some(manager) = self.context.cookie_manager() else { return };
        for line in lines {
            if let Some(mut cookie) = soup::Cookie::parse(line, home.as_ref()) {
                let _ = manager.add_cookie_future(&mut cookie).await;
            }
        }
    }

    /// The page's sign-in, as a `Cookie` header.
    async fn cookies(&self) -> Result<String, String> {
        let cookies = match self.context.cookie_manager() {
            Some(manager) => manager.cookies_future(&self.home.to_string()).await.map_err(|e| e.message().to_string())?,
            None => Vec::new(),
        };
        Ok(cookies.into_iter().filter_map(|mut c| c.to_cookie_header()).map(|c| c.to_string()).collect::<Vec<_>>().join("; "))
    }

    /// Before a sign-in is sent: is it still Vicar?
    async fn check_pin(&self) -> Result<(), String> {
        if let Some(pin) = &self.pin {
            if !self.home.presents(pin).await.map_err(|e| e.message().to_string())? {
                return Err(tr("Vicar's certificate has changed.", "Vicars Zertifikat hat sich geändert.").into());
            }
        }
        Ok(())
    }

    async fn fetch_and_install(&self) -> Result<(), String> {
        self.check_pin().await?;
        let cookies = self.cookies().await?;
        let program = update::fetch(&self.home.to_string(), &cookies, self.pin.as_ref()).await?;
        if self.ended.get() {
            return Err(String::new());
        }
        update::install(program).await
    }

    /// Puts the sign-in back, then opens Vicar.
    pub fn start(self: &Rc<Self>) {
        let session = self.clone();
        glib::spawn_future_local(async move {
            let cookies = session.state.borrow().cookies.clone();
            session.put_cookies(&cookies).await;
            session.load().await;
        });
    }

    async fn load(self: &Rc<Self>) {
        // Before the first request, which carries the sign-in: is it Vicar?
        if let Some(pin) = &self.pin {
            match self.home.presents(pin).await {
                Ok(true) => {}
                Ok(false) => return self.wrong_certificate(),
                Err(e) => {
                    self.message(unreachable_text(), e.message());
                    return self.retry_later();
                }
            }
        }
        if !self.ended.get() {
            self.failed.set(false);
            self.view.load_uri(&self.state.borrow().url);
        }
    }

    fn retry_later(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        glib::timeout_add_local_once(Duration::from_secs(5), move || {
            if let Some(s) = weak.upgrade().filter(|s| !s.ended.get()) {
                glib::spawn_future_local(async move { s.load().await });
            }
        });
    }

    fn wrong_certificate(&self) {
        let text = tr(
            "Vicar's certificate is not the one this app was installed with, so the connection stays closed. If you renewed it, run the installer again.",
            "Vicars Zertifikat ist nicht das, mit dem diese App installiert wurde. Deshalb bleibt die Verbindung zu. Falls du es erneuert hast, führe den Installer noch einmal aus.",
        );
        self.message(text, "");
    }

    /// A page of the app's own in place of Vicar.
    fn message(&self, text: &str, detail: &str) {
        if !self.ended.get() {
            self.failed.set(true);
            self.view.load_html(&message_page(text, detail), None);
        }
    }

    pub fn reload(self: &Rc<Self>) {
        if self.failed.get() {
            let session = self.clone();
            glib::spawn_future_local(async move { session.load().await });
        } else {
            self.view.reload();
        }
    }

    /// 0 resets it.
    pub fn zoom(&self, by: f64) {
        self.view.set_zoom_level(if by == 0.0 { 1.0 } else { (self.view.zoom_level() + by).clamp(0.5, 3.0) });
    }

    /// Time since the last key or mouse input here. Listening counts as input.
    pub fn idle(&self) -> Duration {
        if self.view.microphone_capture_state() == MediaCaptureState::Active {
            self.last_input.set(now());
        }
        now().saturating_sub(self.last_input.get())
    }

    /// Encrypts the sign-in, settings and drafts if they changed.
    pub async fn save(&self) {
        // Another save is under way (at most two seconds).
        while self.saving.get() {
            glib::timeout_future(Duration::from_millis(50)).await;
        }
        if self.ended.get() || self.failed.get() {
            return;
        }
        self.saving.set(true);
        if let Ok(mut state) = glib::future_with_timeout(Duration::from_secs(2), self.snapshot()).await {
            // It may have come or gone while the page was asked.
            state.token = self.state.borrow().token.clone();
            if state != *self.state.borrow() {
                match self.vault.save(&state) {
                    Ok(()) => {
                        self.state.replace(state);
                    }
                    Err(e) => eprintln!("vicar-desktop: cannot save: {e:?}"),
                }
            }
        }
        self.saving.set(false);
    }

    async fn snapshot(&self) -> State {
        let mut state = self.state.borrow().clone();
        // null on any page but Vicar's; the last known storage then stays.
        let script = format!(
            "(() => {{
               if (location.origin !== {} || !sessionStorage.getItem({RESTORED:?})) return null;
               const session = {{ ...sessionStorage }};
               delete session[{RESTORED:?}];
               return JSON.stringify([{{ ...localStorage }}, session]);
             }})()",
            json(&self.home.to_string())
        );
        if let Ok(value) = self.view.evaluate_javascript_future(&script, None, None).await {
            if value.is_string() {
                state.storage = value.to_string();
            }
        }
        if let Some(manager) = self.context.cookie_manager() {
            if let Ok(cookies) = manager.cookies_future(&state.url).await {
                state.cookies = cookies.into_iter().filter_map(|mut c| c.to_set_cookie_header()).map(|c| c.to_string()).collect();
            }
        }
        state
    }

    /// Ends WebKit's processes, and with them everything they had in memory.
    pub fn end(&self) {
        self.ended.set(true);
        // They quote your agents: gone from the desktop as well.
        if let Some(app) = gio::Application::default() {
            self.notes.take().iter().for_each(|tag| app.withdraw_notification(tag));
        }
        self.view.terminate_web_process();
        // SAFETY: the view is out of the window, and `ended` keeps this
        // session from touching it again.
        unsafe { self.view.destroy() };
    }
}

fn http() -> soup::Session {
    soup::Session::builder().timeout(15).build()
}

fn unreachable_text() -> &'static str {
    tr(
        "Vicar cannot be reached. Is this PC at home or connected to your VPN? Trying again every few seconds.",
        "Vicar ist nicht erreichbar. Ist dieser PC zu Hause oder mit deinem VPN verbunden? Neuer Versuch alle paar Sekunden.",
    )
}

fn web_context() -> WebContext {
    let context = WebContext::new_ephemeral();
    // The process that runs the page's code sees neither your files nor other programs.
    context.set_sandbox_enabled(true);

    context.connect_download_started(move |_, download| {
        download.connect_decide_destination(|download, name| {
            let dir = glib::user_special_dir(glib::UserDirectory::Downloads).unwrap_or_else(glib::home_dir);
            let _ = fs::create_dir_all(&dir);
            download.set_destination(&free_path(&dir, name).to_string_lossy());
            true
        });
        download.connect_finished(move |download| {
            // Also emitted after a failure, but then without a finished file.
            if let Some(path) = download.destination().filter(|p| Path::new(p.as_str()).exists()) {
                let note = gio::Notification::new(tr("Download saved", "Download gespeichert"));
                note.set_body(Some(&path));
                if let Some(app) = gio::Application::default() {
                    app.send_notification(None, &note);
                }
            }
        });
    });
    context
}

fn web_view(context: &WebContext, state: &State, home: &Origin) -> WebView {
    let settings = Settings::new();
    settings.set_enable_media_stream(true); // microphone
    settings.set_enable_developer_extras(false);
    // Vicar speaks on its own, not only after a click.
    let policies = WebsitePolicies::builder().autoplay(AutoplayPolicy::Allow).build();
    let content = UserContentManager::new();
    let storage = if state.storage.is_empty() { "[{},{}]" } else { &state.storage };
    content.add_script(&start_script(storage, home));
    let view =
        WebView::builder().web_context(context).settings(&settings).website_policies(&policies).user_content_manager(&content).build();

    // Only Vicar's own page runs in this window, so it may use the microphone.
    view.connect_permission_request(|_, request| {
        let audio =
            request.downcast_ref::<UserMediaPermissionRequest>().is_some_and(|r| r.is_for_audio_device() && !r.is_for_video_device());
        if audio || request.is::<DeviceInfoPermissionRequest>() {
            request.allow();
        } else {
            request.deny();
        }
        true
    });

    // Links to other sites open in the browser.
    let home = home.clone();
    view.connect_decide_policy(move |view, decision, kind| match kind {
        PolicyDecisionType::NavigationAction | PolicyDecisionType::NewWindowAction => {
            let target = decision
                .downcast_ref::<NavigationPolicyDecision>()
                .and_then(|d| d.navigation_action())
                .and_then(|a| a.request())
                .and_then(|r| r.uri())
                .unwrap_or_default();
            let ours = ["about:", "blob:"].iter().any(|s| target.starts_with(s)) || origin(&target).as_ref() == Some(&home);
            if ours && kind == PolicyDecisionType::NavigationAction {
                return false;
            }
            decision.ignore();
            if ours {
                view.load_uri(&target);
            } else if ["http://", "https://", "mailto:"].iter().any(|s| target.starts_with(s)) {
                let window = view.toplevel().and_downcast::<gtk::Window>();
                if let Err(e) = gtk::show_uri_on_window(window.as_ref(), &target, gtk::current_event_time()) {
                    eprintln!("vicar-desktop: cannot open a link: {e}");
                }
            }
            true
        }
        // Files the page cannot show, such as the Android app.
        _ => match decision.downcast_ref::<ResponsePolicyDecision>() {
            Some(d) if !d.is_mime_type_supported() => {
                decision.download();
                true
            }
            _ => false,
        },
    });
    view
}

/// Runs before Vicar's own scripts: fills the page's storage, once, and lets
/// the app show its notifications.
fn start_script(storage: &str, home: &Origin) -> UserScript {
    let source = format!(
        "if (location.origin === {0} && !sessionStorage.getItem({RESTORED:?})) {{
           const [local, session] = JSON.parse({1});
           for (const [k, v] of Object.entries(local)) localStorage.setItem(k, v);
           for (const [k, v] of Object.entries(session)) sessionStorage.setItem(k, v);
           sessionStorage.setItem({RESTORED:?}, '1');
         }}
         if (location.origin === {0}) {{
           {2}
           window.vicarDesktop = {{
             version: {3},
             update: () => webkit.messageHandlers.{UPDATE}.postMessage(''),
             pair: () => webkit.messageHandlers.{SIGN_IN}.postMessage('pair'),
             signIn: () => webkit.messageHandlers.{SIGN_IN}.postMessage('renew'),
           }};
         }}",
        json(&home.to_string()),
        json(storage),
        include_str!("notify.js"),
        json(update::VERSION),
    );
    UserScript::new(&source, UserContentInjectedFrames::TopFrame, UserScriptInjectionTime::Start, &[], &[])
}

/// A string as a JavaScript literal.
fn json(text: &str) -> String {
    serde_json::to_string(text).expect("a string is always valid JSON")
}

/// Time since boot, sleep included.
fn now() -> Duration {
    let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: `t` is valid for the call.
    unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut t) };
    Duration::new(t.tv_sec as u64, t.tv_nsec as u32)
}

/// Host and port of an https address. Anything unencrypted has no origin here.
#[derive(Clone, Debug, PartialEq)]
pub struct Origin {
    host: String,
    port: u16,
}

pub fn origin(url: &str) -> Option<Origin> {
    let uri = glib::Uri::parse(url, glib::UriFlags::NONE).ok()?;
    if !uri.scheme().eq_ignore_ascii_case("https") {
        return None;
    }
    let host = uri.host().filter(|h| !h.is_empty())?.to_lowercase();
    Some(Origin { host, port: u16::try_from(uri.port()).unwrap_or(443) })
}

/// As the page sees it in `location.origin`.
impl std::fmt::Display for Origin {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let (open, close) = if self.host.contains(':') { ("[", "]") } else { ("", "") };
        write!(f, "https://{open}{}{close}", self.host)?;
        if self.port != 443 {
            write!(f, ":{}", self.port)?;
        }
        Ok(())
    }
}

impl Origin {
    /// Connects and compares the certificate; sends nothing.
    async fn presents(&self, pin: &gio::TlsCertificate) -> Result<bool, glib::Error> {
        let client = gio::SocketClient::new();
        client.set_timeout(8);
        let address = gio::NetworkAddress::new(&self.host, self.port);
        let socket = client.connect_future(&address).await?;
        let tls = gio::TlsClientConnection::new(&socket, Some(&address))?;
        let expected = pin.clone();
        tls.connect_accept_certificate(move |_, cert, _| cert.is_same(&expected));
        match tls.handshake_future(glib::Priority::DEFAULT).await {
            Ok(()) => Ok(tls.peer_certificate().is_some_and(|c| c.is_same(pin))),
            Err(e) if e.matches(gio::TlsError::BadCertificate) => Ok(false),
            Err(e) => Err(e),
        }
    }
}

/// `name` in `dir`, or `name (2)` and so on if that is taken.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let name = Path::new(name).file_name().unwrap_or("vicar-download".as_ref());
    let (stem, ext) = (Path::new(name).file_stem().unwrap_or(name), Path::new(name).extension());
    let mut path = dir.join(name);
    let mut n = 2;
    while path.exists() {
        let mut next = stem.to_os_string();
        next.push(format!(" ({n})"));
        if let Some(ext) = ext {
            next.push(".");
            next.push(ext);
        }
        path = dir.join(next);
        n += 1;
    }
    path
}

fn message_page(text: &str, detail: &str) -> String {
    format!(
        r#"<!doctype html><meta charset="utf-8"><title>Vicar</title>
<body style="margin:0;height:100vh;display:grid;place-content:center;background:#15130f;color:#e8e0d0;font:16px/1.5 sans-serif">
<div style="max-width:32em;padding:2em"><p>{}</p><p style="opacity:.6;font-size:13px">{}</p></div>"#,
        glib::markup_escape_text(text),
        glib::markup_escape_text(detail),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_compare_by_host_and_port_and_need_https() {
        let home = origin("https://192.168.0.10:3077").unwrap();
        assert_eq!(home.to_string(), "https://192.168.0.10:3077");
        assert_eq!(origin("https://192.168.0.10:3077/#/settings"), Some(home));
        assert_eq!(origin("https://Example.com/"), origin("https://example.com:443/x"));
        assert_eq!(origin("https://example.com:443").unwrap().to_string(), "https://example.com");
        assert_ne!(origin("https://192.168.0.10:3077"), origin("https://192.168.0.10:3077@example.com/"));
        assert_eq!(origin("https://[fd00::1]:3077/").unwrap().to_string(), "https://[fd00::1]:3077");
        for refused in ["http://192.168.0.10:3077", "file:///etc/passwd", ""] {
            assert_eq!(origin(refused), None);
        }
    }

    #[test]
    fn downloads_never_overwrite_or_leave_the_folder() {
        let dir = std::env::temp_dir().join(format!("vicar-desktop-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(free_path(&dir, "../../notes.md"), dir.join("notes.md"));
        fs::write(dir.join("notes.md"), "").unwrap();
        assert_eq!(free_path(&dir, "notes.md"), dir.join("notes (2).md"));
        assert_eq!(free_path(&dir, ".."), dir.join("vicar-download"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn message_pages_escape_what_they_show() {
        assert!(!message_page("a", "<script>").contains("<script>"));
    }
}
