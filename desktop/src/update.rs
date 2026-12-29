//! The app's own update: a newer build from its Vicar takes the place of the
//! running program, which then starts it. What comes over the connection is
//! vouched for like the page: by the pinned certificate.

use std::fs;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use gtk::{gio, glib};
use soup::prelude::*;
use zeroize::Zeroizing;

use crate::tr;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Asked at the start: once the file is replaced, the system no longer names it.
static PROGRAM: OnceLock<PathBuf> = OnceLock::new();
static RESTART: AtomicBool = AtomicBool::new(false);
type Key = Zeroizing<[u8; 32]>;
/// The vault's key on its way to the new program.
static KEY: Mutex<Option<Key>> = Mutex::new(None);
/// Names the pipe the new program finds it in. The number is no secret.
const KEY_FD: &str = "VICAR_DESKTOP_KEY_FD";

pub fn remember_program() {
    if let Ok(path) = std::env::current_exe() {
        let _ = PROGRAM.set(path);
    }
}

/// The app was unlocked when you pressed the button, so the new version may
/// open the same vault without asking for the password again.
pub fn restart_after_exit(key: Key) {
    if let Ok(mut slot) = KEY.lock() {
        *slot = Some(key);
    }
    RESTART.store(true, Ordering::Relaxed);
}

/// The last thing `main` does. Only returns if there is nothing to start.
pub fn start_new_program() {
    if let (true, Some(program)) = (RESTART.load(Ordering::Relaxed), PROGRAM.get()) {
        let mut command = Command::new(program);
        // Without the pipe it only asks for the password.
        let pipe = KEY.lock().ok().and_then(|mut key| key.take()).and_then(|key| into_pipe(&key).ok());
        if let Some(pipe) = &pipe {
            command.env(KEY_FD, pipe.as_raw_fd().to_string());
        }
        let error = command.exec();
        eprintln!("vicar-desktop: cannot start the new version: {error}");
    }
}

/// The key in a pipe: it lives in the kernel's memory only and can be read
/// once. The end to read from survives `exec`, the other one is closed.
fn into_pipe(key: &Key) -> std::io::Result<fs::File> {
    let mut fds = [0; 2];
    // SAFETY: `fds` has room for both ends; each then has exactly one owner.
    let (read, mut write) = unsafe {
        if libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        (fs::File::from_raw_fd(fds[0]), fs::File::from_raw_fd(fds[1]))
    };
    write.write_all(key.as_slice())?;
    // SAFETY: a plain system call on a descriptor this function owns.
    if unsafe { libc::fcntl(read.as_raw_fd(), libc::F_SETFD, 0) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(read)
}

/// The key the program before this one left, if this start is an update. To be
/// called before anything else is started, which would inherit the pipe.
pub fn take_key() -> Option<Key> {
    let fd = std::env::var(KEY_FD).ok()?;
    std::env::remove_var(KEY_FD);
    from_pipe(fd.parse().ok().filter(|fd| *fd > 2)?)
}

fn from_pipe(fd: i32) -> Option<Key> {
    // SAFETY: only asks whether the descriptor is open.
    if unsafe { libc::fcntl(fd, libc::F_GETFD) } < 0 {
        return None;
    }
    // SAFETY: open, and named by whoever started this program as ours to take.
    let mut pipe = unsafe { fs::File::from_raw_fd(fd) };
    if !pipe.metadata().ok()?.file_type().is_fifo() {
        return None;
    }
    let mut key = Zeroizing::new([0; 32]);
    pipe.read_exact(key.as_mut_slice()).ok()?;
    Some(key)
}

/// A build Vicar hands out (`src/desktop.js`).
#[derive(serde::Deserialize)]
struct Offer {
    arch: String,
    version: Option<Build>,
}

#[derive(serde::Deserialize)]
struct Build {
    name: String,
    sha256: String,
}

pub struct Program {
    version: String,
    bytes: glib::Bytes,
}

/// "1.10.0" is newer than "1.9.3".
fn newer(offered: &str, installed: &str) -> bool {
    let parts = |v: &str| v.split('.').map(|n| n.parse::<u32>().ok()).collect::<Option<Vec<_>>>();
    matches!((parts(offered), parts(installed)), (Some(a), Some(b)) if a > b)
}

/// The newer build from Vicar at `home`, complete and unchanged.
pub async fn fetch(home: &str, cookies: &str, pin: Option<&gio::TlsCertificate>) -> Result<Program, String> {
    let session = soup::Session::builder().timeout(30).build();
    let cookies = ("Cookie", cookies);
    let answer = ask(&session, "GET", &format!("{home}/api/app/desktop"), cookies, None, pin).await?.0;
    let offer: Offer = serde_json::from_slice(&answer).map_err(|e| e.to_string())?;
    let build = offer
        .version
        .filter(|b| offer.arch == std::env::consts::ARCH && newer(&b.name, VERSION))
        .ok_or_else(|| tr("Vicar has no newer version for this PC.", "Vicar hat keine neuere Version für diesen PC."))?;
    let bytes = ask(&session, "GET", &format!("{home}/api/app/desktop/program"), cookies, None, pin).await?.0;
    let sum = glib::compute_checksum_for_bytes(glib::ChecksumType::Sha256, &bytes);
    if sum.as_deref() != Some(build.sha256.as_str()) {
        return Err(tr("The download arrived damaged.", "Der Download kam beschädigt an.").into());
    }
    Ok(Program { version: build.name, bytes })
}

/// Vicar no longer takes this sign-in.
pub const SIGNED_OUT: &str = "HTTP 401";

/// One request to Vicar, `who` being the header that signs it. Gives the body
/// and the `Set-Cookie` lines of an answer with status 200.
pub async fn ask(
    session: &soup::Session,
    method: &str,
    url: &str,
    who: (&str, &str),
    json: Option<String>,
    pin: Option<&gio::TlsCertificate>,
) -> Result<(glib::Bytes, Vec<String>), String> {
    let message = soup::Message::new(method, url).map_err(|e| e.to_string())?;
    message.set_flags(soup::MessageFlags::NO_REDIRECT);
    if let Some(headers) = message.request_headers() {
        headers.append(who.0, who.1);
    }
    if let Some(json) = json {
        message.set_request_body_from_bytes(Some("application/json"), Some(&glib::Bytes::from_owned(json.into_bytes())));
    }
    if let Some(pin) = pin.cloned() {
        message.connect_accept_certificate(move |_, cert, _| cert.is_same(&pin));
    }
    let body = session.send_and_read_future(&message, glib::Priority::DEFAULT).await.map_err(|e| e.message().to_string())?;
    // Also not one the PC would trust.
    if pin.is_some_and(|pin| !message.tls_peer_certificate().is_some_and(|c| c.is_same(pin))) {
        return Err(tr("Vicar's certificate has changed.", "Vicars Zertifikat hat sich geändert.").into());
    }
    match message.status_code() {
        200 => {
            let mut cookies = Vec::new();
            if let Some(headers) = message.response_headers() {
                headers.foreach(|name, value| {
                    if name.eq_ignore_ascii_case("set-cookie") {
                        cookies.push(value.to_string());
                    }
                });
            }
            Ok((body, cookies))
        }
        code => Err(format!("HTTP {code}")),
    }
}

/// Puts it in the place of the running program, if it starts on this PC.
pub async fn install(program: Program) -> Result<(), String> {
    let target = PROGRAM.get().ok_or("/proc/self/exe")?;
    gio::spawn_blocking(move || replace(target, &program.bytes, &program.version)).await.map_err(|_| "Internal error")?
}

fn replace(target: &Path, bytes: &[u8], version: &str) -> Result<(), String> {
    let new = target.with_file_name(".vicar-desktop.update");
    let result = write(&new, bytes)
        .map_err(|e| format!("{}: {e}", new.display()))
        .and_then(|()| starts(&new, version))
        .and_then(|()| fs::rename(&new, target).map_err(|e| format!("{}: {e}", target.display())));
    if result.is_err() {
        let _ = fs::remove_file(&new);
    }
    result
}

fn write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let _ = fs::remove_file(path); // left from an update that was cut off
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o700).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn starts(program: &Path, version: &str) -> Result<(), String> {
    let run = Command::new(program).arg("--version").output().map_err(|e| e.to_string())?;
    if run.status.success() && String::from_utf8_lossy(&run.stdout).trim() == version {
        return Ok(());
    }
    let why = String::from_utf8_lossy(&run.stderr);
    Err(format!(
        "{} {}",
        tr(
            "The new version does not start on this PC, so the old one stays. The installer adds what is missing.",
            "Die neue Version startet auf diesem PC nicht, deshalb bleibt die alte. Der Installer ergänzt, was fehlt.",
        ),
        why.trim()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_number() {
        assert!(newer("0.10.0", "0.9.3"));
        assert!(newer("1.0.0", "0.9.3"));
        for (offered, installed) in [("0.3.0", "0.3.0"), ("0.2.9", "0.3.0"), ("", "0.3.0"), ("1.x.0", "0.3.0")] {
            assert!(!newer(offered, installed), "{offered}");
        }
    }

    #[test]
    fn the_key_goes_through_the_pipe_once() {
        use std::os::fd::IntoRawFd;
        let key = Zeroizing::new([42; 32]);
        let fd = into_pipe(&key).unwrap().into_raw_fd();
        assert_eq!(from_pipe(fd).as_deref(), Some(&[42; 32]));
        // Not a pipe, or too short: then the app asks for the password.
        assert!(from_pipe(fs::File::open("/dev/null").unwrap().into_raw_fd()).is_none());
        assert!(from_pipe(1_000_000).is_none());
    }

    #[test]
    fn only_a_program_that_starts_replaces_the_old_one() {
        let dir = std::env::temp_dir().join(format!("vicar-desktop-update-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("vicar-desktop");
        fs::write(&target, "old").unwrap();
        let good = b"#!/bin/sh\necho 9.0.0\n";
        for (bytes, version) in [(&b"#!/bin/sh\necho missing.so >&2; exit 127\n"[..], "9.0.0"), (&good[..], "9.0.1")] {
            assert!(replace(&target, bytes, version).is_err());
            assert_eq!(fs::read(&target).unwrap(), b"old");
        }
        replace(&target, good, "9.0.0").unwrap();
        assert_eq!(fs::read(&target).unwrap(), good);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "nothing is left over");
        fs::remove_dir_all(&dir).unwrap();
    }
}
