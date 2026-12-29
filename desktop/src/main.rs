//! Vicar as a desktop app: one window that shows the web UI of your Vicar,
//! behind a password of its own.
//!
//! The installer (`scripts/desktop-installer.js`) writes two files to
//! `~/.config/vicar-desktop/`:
//!   - `url`: where Vicar is, such as `https://192.168.0.10:3077`
//!   - `cert.pem`: Vicar's self-signed certificate, if it uses one. Exactly
//!     this certificate is accepted, and no other.
//!
//! WebKit runs without any storage on disk. What has to outlive the window
//! (the sign-in, view settings, drafts) is in the encrypted vault (`vault.rs`).

mod session;
mod update;
mod vault;

use std::cell::{Cell, RefCell};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::rc::Rc;
use std::time::Duration;

use gtk::gdk::keys::constants as key;
use gtk::gdk::ModifierType;
use gtk::prelude::*;
use gtk::{gio, glib};
use zeroize::Zeroizing;

use session::{origin, Session, NOTE_ACTION};
use vault::{State, Vault, MIN_PASSWORD};

const APP_ID: &str = "io.github.xplayskillreal.Vicar";
/// Without input for this long, the app locks itself.
/// `~/.config/vicar-desktop/lock-minutes` changes it; 0 turns it off.
const LOCK_MINUTES: u64 = 15;

fn main() -> glib::ExitCode {
    // An update asks the new program this before it takes the old one's place:
    // it only answers if this PC has every library it needs.
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", update::VERSION);
        return glib::ExitCode::SUCCESS;
    }
    update::remember_program();
    harden();
    // Before anything else is started: it would inherit the pipe.
    let key = Cell::new(update::take_key());
    // The name the desktop matches the window with its launcher and icon by.
    glib::set_prgname(Some(APP_ID));
    glib::set_application_name("Vicar");

    let app = gtk::Application::new(Some(APP_ID), Default::default());
    app.connect_activate(move |app| match app.windows().first() {
        Some(window) => window.present(), // started a second time
        None => Shell::open(app, key.take()),
    });
    let code = app.run();
    update::start_new_program();
    code
}

/// Before any other thread runs.
fn harden() {
    // Switches that would write the TLS keys to a file, open a debugging port
    // or turn WebKit's sandbox off.
    for name in ["SSLKEYLOGFILE", "WEBKIT_INSPECTOR_SERVER", "WEBKIT_INSPECTOR_HTTP_SERVER", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"] {
        std::env::remove_var(name);
    }
    // SAFETY: plain system calls with valid arguments.
    unsafe {
        // Other programs of the same user can neither read this process's
        // memory nor attach to it.
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
        // No memory dumps after a crash, WebKit's processes included. 1, not
        // 0: that also keeps the kernel from piping one to systemd-coredump.
        let limit = libc::rlimit { rlim_cur: 1, rlim_max: 1 };
        libc::setrlimit(libc::RLIMIT_CORE, &limit);
        libc::umask(0o077);
    }
    // WebKitGTK's DMA-BUF renderer leaves the window empty with many versions
    // of NVIDIA's driver. An own setting of this variable wins.
    const DMABUF: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    if Path::new("/proc/driver/nvidia/version").exists() && std::env::var_os(DMABUF).is_none() {
        std::env::set_var(DMABUF, "1");
    }
}

/// What opens the vault.
enum Unlock {
    Password(Zeroizing<String>),
    /// The first start: this one makes it.
    NewPassword(Zeroizing<String>),
    /// After an update of an unlocked app.
    Key(Zeroizing<[u8; 32]>),
}

/// The window: either the lock screen or an unlocked session.
struct Shell {
    window: gtk::ApplicationWindow,
    config: PathBuf,
    vault: PathBuf,
    session: RefCell<Option<Rc<Session>>>,
    closing: Cell<bool>,
    /// Kept for their signals.
    buses: RefCell<Vec<gio::DBusConnection>>,
}

impl Shell {
    /// `key`: from the version before an update, which was unlocked.
    fn open(app: &gtk::Application, key: Option<Zeroizing<[u8; 32]>>) {
        let window = gtk::ApplicationWindow::builder()
            .application(app)
            .title("Vicar")
            .icon_name(APP_ID)
            .default_width(1280)
            .default_height(840)
            .build();
        let data = glib::user_data_dir().join("vicar-desktop");
        let shell = Rc::new(Shell {
            window,
            config: glib::user_config_dir().join("vicar-desktop"),
            vault: data.join("vault"),
            session: RefCell::default(),
            closing: Cell::new(false),
            buses: RefCell::default(),
        });
        remove_unencrypted(&data);

        let s = shell.clone();
        shell.window.connect_key_press_event(move |_, event| s.key(event));
        let s = shell.clone();
        shell.window.connect_delete_event(move |window, _| {
            if s.closing.replace(true) || s.session.borrow().is_none() {
                return glib::Propagation::Proceed;
            }
            // Save first; the window closes when that is done.
            let (s, window) = (s.clone(), window.clone());
            glib::spawn_future_local(async move {
                s.lock().await;
                window.close();
            });
            glib::Propagation::Stop
        });
        let s = shell.clone();
        glib::timeout_add_seconds_local(5, move || {
            s.tick();
            glib::ControlFlow::Continue
        });
        let clicked = gio::SimpleAction::new(NOTE_ACTION, Some(glib::VariantTy::STRING));
        let s = shell.clone();
        clicked.connect_activate(move |_, tag| {
            s.window.present();
            if let (Some(session), Some(tag)) = (s.session.borrow().as_ref(), tag.and_then(|t| t.get::<String>())) {
                session.notification_clicked(&tag);
            }
        });
        app.add_action(&clicked);
        shell.lock_with_the_pc();
        shell.show_lock_screen("");
        shell.window.show_all();
        if let Some(key) = key {
            shell.window.set_sensitive(false); // for the moment it takes
            glib::spawn_future_local(async move {
                shell.unlock(Unlock::Key(key)).await;
                shell.window.set_sensitive(true);
            });
        }
    }

    fn key(self: &Rc<Self>, event: &gtk::gdk::EventKey) -> glib::Propagation {
        let ctrl = event.state() & (ModifierType::CONTROL_MASK | ModifierType::MOD1_MASK) == ModifierType::CONTROL_MASK;
        let session = self.session.borrow().clone();
        match (event.keyval(), session) {
            (key::F11, _) => {
                let full = self.window.window().is_some_and(|w| w.state().contains(gtk::gdk::WindowState::FULLSCREEN));
                if full {
                    self.window.unfullscreen()
                } else {
                    self.window.fullscreen()
                }
            }
            (key::l, Some(_)) if ctrl => self.lock_soon(),
            (key::plus | key::equal | key::KP_Add, Some(s)) if ctrl => s.zoom(0.1),
            (key::minus | key::KP_Subtract, Some(s)) if ctrl => s.zoom(-0.1),
            (key::_0 | key::KP_0, Some(s)) if ctrl => s.zoom(0.0),
            (key::r, Some(s)) if ctrl => s.reload(),
            (key::F5, Some(s)) => s.reload(),
            _ => return glib::Propagation::Proceed,
        }
        glib::Propagation::Stop
    }

    /// Every few seconds: save what changed, lock when nobody is there.
    fn tick(self: &Rc<Self>) {
        let Some(session) = self.session.borrow().clone() else { return };
        let minutes = fs::read_to_string(self.config.join("lock-minutes")).ok().and_then(|m| m.trim().parse().ok()).unwrap_or(LOCK_MINUTES);
        if minutes > 0 && session.idle() >= Duration::from_secs(minutes.saturating_mul(60)) {
            self.lock_soon();
        } else {
            glib::spawn_future_local(async move { session.save().await });
        }
    }

    /// Lock together with the PC's screen, and before it goes to sleep.
    fn lock_with_the_pc(self: &Rc<Self>) {
        let watched = [
            (gio::BusType::Session, None, "org.freedesktop.ScreenSaver", "ActiveChanged"),
            (gio::BusType::Session, None, "org.gnome.ScreenSaver", "ActiveChanged"),
            (gio::BusType::System, Some("org.freedesktop.login1"), "org.freedesktop.login1.Session", "Lock"),
            (gio::BusType::System, Some("org.freedesktop.login1"), "org.freedesktop.login1.Manager", "PrepareForSleep"),
        ];
        for (kind, sender, interface, signal) in watched {
            let Ok(bus) = gio::bus_get_sync(kind, gio::Cancellable::NONE) else { continue };
            let weak = Rc::downgrade(self);
            bus.signal_subscribe(
                sender,
                Some(interface),
                Some(signal),
                None,
                None,
                gio::DBusSignalFlags::NONE,
                move |_, _, _, _, _, args| {
                    // `Lock` has no argument; the others say whether it begins or ends.
                    let begins = args.n_children() == 0 || args.child_value(0).get::<bool>() == Some(true);
                    if let (true, Some(shell)) = (begins, weak.upgrade()) {
                        shell.lock_soon();
                    }
                },
            );
            self.buses.borrow_mut().push(bus);
        }
    }

    fn lock_soon(self: &Rc<Self>) {
        let shell = self.clone();
        glib::spawn_future_local(async move { shell.lock().await });
    }

    /// Hides Vicar at once, saves, then ends the page and forgets the key.
    async fn lock(self: &Rc<Self>) {
        let Some(session) = self.session.take() else { return };
        self.show_lock_screen("");
        session.save().await;
        session.end();
    }

    fn show(&self, child: &impl IsA<gtk::Widget>) {
        if let Some(old) = self.window.child() {
            self.window.remove(&old);
        }
        self.window.add(child);
        child.show_all();
    }

    fn show_lock_screen(self: &Rc<Self>, error: &str) {
        let new = !self.vault.exists();
        let form = gtk::Box::new(gtk::Orientation::Vertical, 12);
        form.set_halign(gtk::Align::Center);
        form.set_valign(gtk::Align::Center);
        let title = gtk::Label::new(None);
        title.set_markup("<span size='xx-large' weight='bold'>Vicar</span>");
        let hint = gtk::Label::new(Some(if new {
            tr(
                "Choose a password for this app. It encrypts everything the app stores on this PC, and you enter it at every start. Best use one you use nowhere else.",
                "Wähle ein Passwort für diese App. Es verschlüsselt alles, was die App auf diesem PC speichert, und wird bei jedem Start abgefragt. Nimm am besten eins, das du sonst nirgends nutzt.",
            )
        } else {
            tr("Enter the password of this app.", "Gib das Passwort dieser App ein.")
        }));
        hint.set_line_wrap(true);
        hint.set_max_width_chars(48);
        let password = password_entry(tr("App password", "App-Passwort"));
        let repeat = password_entry(tr("Repeat it", "Wiederholen"));
        let button = gtk::Button::with_label(if new { tr("Set password", "Passwort festlegen") } else { tr("Unlock", "Entsperren") });
        button.style_context().add_class("suggested-action");
        let status = gtk::Label::new(Some(error));
        status.set_line_wrap(true);
        status.set_max_width_chars(48);
        form.add(&title);
        form.add(&hint);
        form.add(&password);
        if new {
            form.add(&repeat);
        }
        form.add(&button);
        form.add(&status);

        let shell = self.clone();
        let (p, r, st, b) = (password.clone(), repeat.clone(), status.clone(), button.clone());
        let submit = move || {
            let entered = Zeroizing::new(p.text().to_string());
            let repeated = Zeroizing::new(r.text().to_string());
            p.set_text("");
            r.set_text("");
            p.grab_focus();
            if new && entered.chars().count() < MIN_PASSWORD {
                return st.set_text(tr("Use at least 10 characters.", "Nimm mindestens 10 Zeichen."));
            }
            if new && entered != repeated {
                return st.set_text(tr("The two passwords differ.", "Die beiden Passwörter sind verschieden."));
            }
            st.set_text(tr("One moment…", "Einen Moment …"));
            for w in [p.upcast_ref::<gtk::Widget>(), r.upcast_ref(), b.upcast_ref()] {
                w.set_sensitive(false);
            }
            let shell = shell.clone();
            glib::spawn_future_local(async move {
                shell.unlock(if new { Unlock::NewPassword(entered) } else { Unlock::Password(entered) }).await
            });
        };
        let submit = Rc::new(submit);
        let s = submit.clone();
        button.connect_clicked(move |_| s());
        let s = submit.clone();
        let (r, second) = (repeat.clone(), new);
        password.connect_activate(move |_| if second { r.grab_focus() } else { s() });
        repeat.connect_activate(move |_| submit());

        if !new {
            let forgot = gtk::Button::with_label(tr("Forgot or change the password", "Passwort vergessen oder ändern"));
            forgot.set_relief(gtk::ReliefStyle::None);
            let shell = self.clone();
            forgot.connect_clicked(move |_| shell.start_over());
            form.add(&forgot);
        }
        self.show(&form);
        password.grab_focus();
    }

    /// A new password means a new vault: without the old one, nobody can read it.
    fn start_over(self: &Rc<Self>) {
        let text = tr(
            "Set a new password? The app then deletes what it stored here (your sign-in, view settings and drafts), and you sign in to Vicar again. Nothing on your Vicar server changes.",
            "Neues Passwort festlegen? Die App löscht dann, was sie hier gespeichert hat (deine Anmeldung, Ansichtseinstellungen und Entwürfe), und du meldest dich neu bei Vicar an. Auf deinem Vicar-Server ändert sich nichts.",
        );
        if self.confirm(text, tr("Delete and set a new one", "Löschen und neu festlegen")) {
            let error = fs::remove_file(&self.vault).err().map(|e| e.to_string()).unwrap_or_default();
            self.show_lock_screen(&error);
        }
    }

    fn confirm(&self, text: &str, yes: &str) -> bool {
        let dialog =
            gtk::MessageDialog::new(Some(&self.window), gtk::DialogFlags::MODAL, gtk::MessageType::Warning, gtk::ButtonsType::None, text);
        dialog.add_button(tr("Cancel", "Abbrechen"), gtk::ResponseType::Cancel);
        dialog.add_button(yes, gtk::ResponseType::Accept);
        dialog.set_default_response(gtk::ResponseType::Cancel);
        let answer = dialog.run();
        dialog.close();
        answer == gtk::ResponseType::Accept
    }

    async fn unlock(self: &Rc<Self>, with: Unlock) {
        match self.try_unlock(with).await {
            Ok(session) => {
                self.show(&session.view);
                session.view.grab_focus();
                session.start();
                *self.session.borrow_mut() = Some(session);
            }
            Err(text) => self.show_lock_screen(&text),
        }
    }

    async fn try_unlock(&self, with: Unlock) -> Result<Rc<Session>, String> {
        let url = fs::read_to_string(self.config.join("url")).unwrap_or_default().trim().to_string();
        let cert = fs::read_to_string(self.config.join("cert.pem")).ok();
        let home = origin(&url).ok_or_else(|| {
            tr(
                "No secure Vicar address (https) is set. Run the installer again.",
                "Es ist keine sichere Vicar-Adresse (https) eingerichtet. Führe den Installer noch einmal aus.",
            )
        })?;
        if !sandbox_works() {
            return Err(tr(
                "WebKit's sandbox does not start on this system, so the app stays closed. It needs the packages bubblewrap and xdg-dbus-proxy, and a kernel that allows user namespaces.",
                "Die Sandbox von WebKit startet auf diesem System nicht, deshalb bleibt die App zu. Sie braucht die Pakete bubblewrap und xdg-dbus-proxy und einen Kernel, der User-Namespaces erlaubt.",
            )
            .into());
        }

        let fresh = State::new(url.clone(), cert.clone());
        let path = self.vault.clone();
        let updated = matches!(with, Unlock::Key(_));
        let opened = gio::spawn_blocking(move || match with {
            Unlock::NewPassword(password) => Vault::create(&path, &password, &fresh).map(|v| (v, fresh)),
            Unlock::Password(password) => Vault::open(&path, &password),
            Unlock::Key(key) => Vault::open_with_key(&path, key),
        })
        .await;
        let (vault, mut state) = match opened {
            Ok(Ok(opened)) => opened,
            Ok(Err(vault::Error::Locked)) if updated => return Err(String::new()), // then the password
            Ok(Err(vault::Error::Locked)) => return Err(tr("Wrong password.", "Falsches Passwort.").into()),
            Ok(Err(vault::Error::Io(e))) => return Err(e.to_string()),
            Err(_) => return Err("Internal error".into()),
        };
        if state.url != url || state.cert != cert {
            let text = format!(
                "{}\n\n{}\n→ {url}",
                tr(
                    "Vicar's address or certificate on this PC has changed. Continue only if you just ran the installer yourself. You then sign in again.",
                    "Vicars Adresse oder Zertifikat auf diesem PC wurde geändert. Mach nur weiter, wenn du gerade selbst den Installer ausgeführt hast. Danach meldest du dich neu an.",
                ),
                state.url
            );
            if !self.confirm(&text, tr("Continue", "Weiter")) {
                return Err(tr(
                    "Still locked. Run the installer again to restore the settings.",
                    "Weiterhin gesperrt. Führe den Installer erneut aus, um die Einstellungen wiederherzustellen.",
                )
                .into());
            }
            // The sign-in belongs to the old server; it does not go to a new one.
            state = State::new(url, cert);
            vault.save(&state).map_err(|e| format!("{e:?}"))?;
        }
        Session::new(vault, state, home)
    }
}

fn password_entry(placeholder: &str) -> gtk::Entry {
    let entry = gtk::Entry::builder().visibility(false).input_purpose(gtk::InputPurpose::Password).placeholder_text(placeholder).build();
    entry.set_width_chars(32);
    entry
}

/// Whether WebKit will be able to start its processes in their sandbox.
fn sandbox_works() -> bool {
    let runs = |program: &str, args: &[&str]| Command::new(program).args(args).output().is_ok_and(|o| o.status.success());
    runs("bwrap", &["--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "true"]) && runs("xdg-dbus-proxy", &["--version"])
}

/// Version 0.1 kept the sign-in and a cache unencrypted.
fn remove_unencrypted(data: &Path) {
    let _ = fs::remove_dir_all(glib::user_cache_dir().join("vicar-desktop"));
    for entry in fs::read_dir(data).into_iter().flatten().flatten() {
        if entry.file_name() != "vault" {
            let path = entry.path();
            let _ = if entry.file_type().is_ok_and(|t| t.is_dir()) { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        }
    }
}

/// The app's few own texts, in the language of the desktop.
fn tr(en: &'static str, de: &'static str) -> &'static str {
    let german = glib::language_names().first().is_some_and(|l| l.starts_with("de"));
    if german {
        de
    } else {
        en
    }
}
