# Vicar for the Linux desktop

Vicar's web UI in a window of its own, behind a password, with an entry in the
application menu. A small Rust program around WebKitGTK.

## Install it

On the PC, open Vicar in a browser over https and sign in. Under *Settings →
Desktop app*, download the installer and run it in a terminal:

```sh
sh ~/Downloads/vicar-desktop-<version>.sh
```

It installs for the current user and carries the app, the address you have open
and Vicar's certificate. You need no account on Vicar's machine. Run a new one
after Vicar got a new address or certificate.

Who can sign in to Vicar's machine over SSH can also use that instead, which
vouches for the certificate as well:

```sh
ssh user@vicar-server node /path/to/vicar/scripts/desktop-installer.js | sh
```

## Update it

When Vicar has a newer app, *Update available* appears at the bottom left, above
Settings. *Settings → Desktop app* shows your version and the newest one;
*Update and restart* gets it and starts it. The app looks at every start, every
hour and when you press *Check for updates*.

An update asks for no password: the app stays unlocked and signed in. The one
to 0.4 still does, since the older version cannot hand anything on.

Versions before 0.3 have no such button: there, the page shows the installer to
run one last time. It also works if an update fails; it adds
missing packages and renews the menu entry and icon, which the button leaves
as they are.

## What it needs

The PC needs:

- Linux on x86_64 with WebKitGTK (`webkit2gtk-4.1`), its sandbox (`bubblewrap`,
  `xdg-dbus-proxy`) and, for the microphone and Vicar's voice, GStreamer's base
  and good plugins. On Arch, CachyOS and
  other systems with pacman the installer adds what is missing (`sudo` asks
  for your password); elsewhere install them first.
- To reach Vicar's address and port, at home or over your VPN. The app opens
  the address the page had when you downloaded the installer. Over SSH it is the
  one you used for that; `ssh … VICAR_URL=https://vicar.example.com
  node …` sets another one, `VICAR_PORT=…` another port. Only https works.

Remove it with:

```sh
rm -rf ~/.local/bin/vicar-desktop ~/.config/vicar-desktop ~/.local/share/vicar-desktop ~/.cache/vicar-desktop \
  ~/.local/share/applications/io.github.xplayskillreal.Vicar.desktop \
  ~/.local/share/icons/hicolor/*/apps/io.github.xplayskillreal.Vicar.*
```

## The app password

At the first start you choose a password for the app (at least 10 characters,
best one you use nowhere else). It encrypts everything the app stores: your
sign-in to Vicar, view settings and unsent drafts. After that you sign in to
Vicar once, with your Vicar password. From then on the app signs in by itself
when Vicar was restarted, with a token of its own, until you sign out, do not use
it for 90 days or take that back: *Settings → Desktop app* lists the PCs and removes them.
A new Vicar password, *Sign out everywhere* and *Lock Vicar* do so too.

- The app asks for it at every start (except the one after an update) and whenever it locks: with **Ctrl L**,
  after 15 minutes without input, when the PC's screen locks and when the PC
  goes to sleep. Another time: `echo 30 > ~/.config/vicar-desktop/lock-minutes`
  (0 turns only this one off).
- A locked app is closed for real: no page, no notifications, no voice until
  you unlock it. While Vicar listens to you, it does not lock by itself.
- Nobody can recover a forgotten password. *Forgot or change the password*
  deletes the encrypted file; you set a new one and sign in to Vicar again. The
  old entry of this PC stays in *Settings → Desktop app* until you remove it.

What it protects against, and what not: [docs/security.md](../docs/security.md#desktop-app).

## Good to know

- Links to other sites open in your browser, downloads go to your download folder.
- Ctrl +, Ctrl − and Ctrl 0 zoom, F5 or Ctrl R reloads, F11 is full screen.
- Notifications (Settings → Notifications) come while the app is unlocked.
- With NVIDIA's driver the app turns off WebKitGTK's DMA-BUF renderer, which
  often leaves the window empty there. `WEBKIT_DISABLE_DMABUF_RENDERER=0` in
  the environment keeps the app from setting it.

## Build it

You need Rust and the development files of WebKitGTK 4.1 (Debian:
`libwebkit2gtk-4.1-dev`, Arch: `webkit2gtk-4.1`).

```sh
cargo test                     # in desktop/
scripts/build-desktop.sh       # in the project folder
```

The script puts the program in `dist/vicar-desktop-x86_64`, where the
installer and the update button take it from, with its version in a `.json` next
to it. Raise the version in `Cargo.toml` (and `Cargo.lock`) with every change:
the app offers itself as an update only when it is higher. A deploy that carries `dist/` brings it along.
