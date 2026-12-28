//! The app's own update: a newer build from its Vicar takes the place of the
//! running program, which then starts it. What comes over the connection is
//! vouched for like the page: by the pinned certificate.

use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use gtk::{gio, glib};
use soup::prelude::*;

use crate::tr;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Asked at the start: once the file is replaced, the system no longer names it.
static PROGRAM: OnceLock<PathBuf> = OnceLock::new();
static RESTART: AtomicBool = AtomicBool::new(false);

pub fn remember_program() {
    if let Ok(path) = std::env::current_exe() {
        let _ = PROGRAM.set(path);
    }
}

pub fn restart_after_exit() {
    RESTART.store(true, Ordering::Relaxed);
}

/// The last thing `main` does. Only returns if there is nothing to start.
pub fn start_new_program() {
    if let (true, Some(program)) = (RESTART.load(Ordering::Relaxed), PROGRAM.get()) {
        let error = Command::new(program).exec();
        eprintln!("vicar-desktop: cannot start the new version: {error}");
    }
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
    let answer = get(&session, &format!("{home}/api/app/desktop"), cookies, pin).await?;
    let offer: Offer = serde_json::from_slice(&answer).map_err(|e| e.to_string())?;
    let build = offer
        .version
        .filter(|b| offer.arch == std::env::consts::ARCH && newer(&b.name, VERSION))
        .ok_or_else(|| tr("Vicar has no newer version for this PC.", "Vicar hat keine neuere Version für diesen PC."))?;
    let bytes = get(&session, &format!("{home}/api/app/desktop/program"), cookies, pin).await?;
    let sum = glib::compute_checksum_for_bytes(glib::ChecksumType::Sha256, &bytes);
    if sum.as_deref() != Some(build.sha256.as_str()) {
        return Err(tr("The download arrived damaged.", "Der Download kam beschädigt an.").into());
    }
    Ok(Program { version: build.name, bytes })
}

async fn get(session: &soup::Session, url: &str, cookies: &str, pin: Option<&gio::TlsCertificate>) -> Result<glib::Bytes, String> {
    let message = soup::Message::new("GET", url).map_err(|e| e.to_string())?;
    message.set_flags(soup::MessageFlags::NO_REDIRECT);
    if let Some(headers) = message.request_headers() {
        headers.append("Cookie", cookies);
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
        200 => Ok(body),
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
            "The new version does not start on this PC, so the old one stays. Running the install command again adds what is missing.",
            "Die neue Version startet auf diesem PC nicht, deshalb bleibt die alte. Der Installationsbefehl ergänzt, was fehlt.",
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
