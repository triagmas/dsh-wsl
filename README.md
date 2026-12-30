<p align="center"><img src="docs/media/logo.png" width="104" alt="DSH WSL logo"></p>

<h1 align="center">DSH WSL</h1>

<p align="center"><b>The original DeepSeek Harness WebUI in a real Windows window, running on your own WSL2.</b></p>

<p align="center"><b>English</b> · <a href="README.ru.md">Русский</a></p>

<p align="center">
  <a href="https://github.com/triagmas/dsh-wsl/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/triagmas/dsh-wsl/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/triagmas/dsh-wsl/releases"><img alt="Release" src="https://img.shields.io/github/v/release/triagmas/dsh-wsl?include_prereleases&label=release"></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6">
  <img alt="Electron" src="https://img.shields.io/badge/electron-45.2.3-2B2E3A">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/triagmas/dsh-wsl?label=license"></a>
</p>

![DSH WSL showing the original DeepSeek Harness WebUI with the app-owned footer bar](docs/media/hero.png)

<p align="center">
  <a href="https://github.com/triagmas/dsh-wsl/releases"><b>⬇ Download for Windows (x64)</b></a>
</p>

DSH WSL is a small Electron shell for WebUIs that run inside WSL2. The first backend
is the native **DeepSeek Harness** (`dsh web`): DSH WSL starts it in your existing
distribution and displays the **untouched official WebUI** — the same interface with
the same capabilities — in a desktop window without browser tabs or an address bar.
No replica UI, no patched upstream build, no duplicated chat interface.

DSH WSL runs **your existing `dsh`** — the same executable an ordinary `dsh web` in a
WSL terminal starts — and keeps the backend's **data** in a separate root inside WSL
(`~/.local/share/wsl-web-shell` by default: its own `DSH_HOME`, agents home, caches,
temporary files and default workspace). Sessions, projects and credentials of the
official Windows DeepSeek Harness are never touched. Because that data root is separate,
sessions created through the app are not shared with a `dsh web` you start in a terminal.
You can turn isolation off in Settings to use your normal `~/.dsh` data instead (the
executable is still the one installed in the distribution); this is data isolation, not
an OS sandbox.

Normally DSH WSL starts its own `dsh web` and owns it. If a verified `dsh web` for this
profile is already running — for example from a systemd unit started at boot — DSH WSL
attaches to it instead: it reports the backend as external, never stops, restarts or
updates it, and leaves the fixed port to it. When that backend disappears, the app waits
for its launcher to bring it back and re-attaches; if it does not return, the app starts
its own backend on the next free port beside the fixed one.

> **Release status.** The current published prerelease is
> [`v0.1.0-beta.19`](https://github.com/triagmas/dsh-wsl/releases/tag/v0.1.0-beta.19) —
> built from `main@be7149b` by Windows CI run
> [`50966550795`](https://github.com/triagmas/dsh-wsl/actions/runs/50966550795). It ships
> both variants from that one commit:
> [`DSH-WSL-0.1.0-beta.19-x64-Portable.exe`](https://github.com/triagmas/dsh-wsl/releases/download/v0.1.0-beta.19/DSH-WSL-0.1.0-beta.19-x64-Portable.exe),
> [`DSH-WSL-0.1.0-beta.19-x64-Setup.exe`](https://github.com/triagmas/dsh-wsl/releases/download/v0.1.0-beta.19/DSH-WSL-0.1.0-beta.19-x64-Setup.exe)
> and [`SHA256SUMS.txt`](https://github.com/triagmas/dsh-wsl/releases/download/v0.1.0-beta.19/SHA256SUMS.txt).
> Since `v0.1.0-beta.13` the file names carry the beta number; the earlier
> `DSH-WSL-0.1.0-x64-…` assets belong to `v0.1.0-beta.2` … `v0.1.0-beta.12`. There is no
> stable release yet — every tag is a prerelease. This one adds Windows notifications when a DSH
> turn finishes while the app window is out of sight: a one-way observer preload reads the chat's
> running marker and the main process shows the toast, which opens the window on click. Only the
> visible conversation is observed, and only while the app runs (issue #62).

> **R3 candidate status — not released.** The R3 stabilization candidate on
> `feat/r3-stabilization` is under independent review and is **not ready**. Native
> Windows/WSL2 acceptance on that candidate found blocking regressions: **Quit exits the
> app but does not leave the app-owned backend (or the attached keepalive) running**,
> the **microphone consent dialog is never reached** for the trusted WebUI, and a
> **first-start terminal error hides the splash/error overlay** (Tray → Open still shows
> it). Details, evidence and the blocked verdict are in
> [docs/evidence/r3-candidate.md](docs/evidence/r3-candidate.md). The published
> `v0.1.0-beta.19` release below is unchanged.

## What you get

**Your own WSL, your own data.** Agents, models, tools and project files stay inside
your Linux distribution. DSH WSL never silently changes WSL, Node.js or a globally
installed `dsh`, and it never touches the official Windows DeepSeek Harness installation
or your projects. It has no automatic updater: when a newer release exists, the footer
pill opens a window that names the installed and available versions and shows the exact
commands. You can copy them into a WSL terminal, or — when the app can safely stop and
start the backend — press **Run in WSL console** to run the same lines in a visible
console where `sudo` asks for the password. DSH WSL never reads or stores that password.

**A window that behaves like an app.**

<p align="center"><img src="docs/media/tray-menu.png" width="300" alt="The tray menu: Focus window, Status, Restart WebUI, Settings, Quit"></p>

Closing the window keeps the app in the tray: *Focus window* (or *Open* while hidden),
live *Status*, *Restart WebUI* (app-owned backend only; becomes *Retry* in the error
state), *Settings…*, *Quit*. An app-owned backend is restarted after an unexpected loss
with bounded retries (4 by default, configurable) while the window shows a reconnecting
overlay. If recovery cannot proceed safely — the stopped process cannot be probed,
ownership is unknown, or attempts are exhausted — the app enters the terminal error state
with **Retry** (the tray also offers Retry); when an attached backend rejects this
profile's session, the error includes a sign-in form for the `dsh web:` URL. An attached
external backend is never restarted or signalled. **Quit** exits the app but leaves the
app-owned backend running; the next start verifies and adopts it. The app never tears
down WSL.

**A thin status bar, never a second UI.** The app-owned 32 px bar shows the live
connection state, the running DSH version and the latest GitHub release. The gear
opens a compact settings popover (distribution, port, isolation, workspace) — the
WebUI itself is never modified.

| Footer bar | Settings popover |
|---|---|
| ![Footer bar](docs/media/footer-bar.png) | ![Settings popover](docs/media/footer-settings.png) |

**A manual, honest update.** There is no automatic update and no in-app updater. When a
newer published release exists, the footer pill opens the update window: it shows the
installed and available version, the distribution, the executable and the installation
scope (`npm`/`pnpm`, user or system), plus the exact commands for the inspected
installation. `npm` commands name the exact manager path and prefix, `pnpm` commands the
exact global directory; an unwritable prefix gets `sudo env "PATH=$PATH"`. A systemd unit
behind an attached backend is named read-only: `sudo systemctl stop/start <unit>` for a
system unit and `systemctl --user` for a user unit. A hand-started or app-owned backend
gets the install line and an instruction to stop it first. When the manager, version or
target cannot be proven, no command is invented — the window says why.

Each line has its own **Copy** button and there is **Copy all**; **Check again** repeats
the read-only inspection and the release lookup. **Run in WSL console** is offered only
for an app-owned backend, a proven absent backend, or an attached backend with a
discovered system unit — and only when the prefix is writable; user units, hand-started
backends, unconfirmed saved backends and unwritable prefixes stay copy-only. Pressing it
revalidates the live target, pauses the supervisor and stops only the app-owned backend
(an attached backend is never signalled), then runs the same lines in a visible console.
`sudo` asks for the password once before anything is stopped. Afterwards the supervisor
resumes and the app re-reads the exact inspected executable: success is decided by its
version, not by the exit code. On failure the window offers the previous-version install
line to copy — there is no automatic rollback, snapshot or journal. If the console is
closed or interrupted, the script's start retry is best effort: without a terminal for
`sudo` the service may stay stopped, and the printed start line must be run manually in
a WSL terminal. Full behaviour: [docs/update.md](docs/update.md).

## Portable or Setup

Both packages are built from the same commit and behave the same; pick how you want
the app to live on your machine.

| | **Portable** | **Setup** |
|---|---|---|
| File | `DSH-WSL-<version>-x64-Portable.exe` | `DSH-WSL-<version>-x64-Setup.exe` |
| Installation | none — double-click to run | normal Windows setup wizard |
| Admin rights | none | none (per-user) |
| Shortcuts | none | Start-menu entry, optional desktop shortcut |
| Uninstall | delete the EXE | Installed apps → *DSH WSL* → Uninstall |

Both share the same profile (`%APPDATA%\wsl-web-shell`), the same isolated data
directory in WSL and therefore the same shared `dsh` installation, so settings and the
DeepSeek Harness version are the same whichever you start.
Details, installer behaviour and CI checks: [docs/packaging.md](docs/packaging.md).

## Quick start

**You need:** Windows 10/11 x64 with WSL2, an existing distribution (default preset
`Ubuntu`) and the DeepSeek Harness CLI `dsh` installed **by you** inside it (for example
`npm install -g @deepseek-ai/dsh`). DSH WSL never installs a copy of its own.

1. Open the [releases page](https://github.com/triagmas/dsh-wsl/releases) — currently
   [`v0.1.0-beta.19`](https://github.com/triagmas/dsh-wsl/releases/tag/v0.1.0-beta.19) —
   and download `DSH-WSL-0.1.0-beta.19-x64-Portable.exe` (no install) or
   `DSH-WSL-0.1.0-beta.19-x64-Setup.exe`, then verify it against the `SHA256SUMS.txt`
   published with it. The binaries are unsigned, so SmartScreen may warn about an unknown
   publisher. Builds from Windows CI (`dsh-wsl-windows-x64` artifact) are development
   artifacts for testing unreleased commits, not a substitute for the published files.
   There is no stable release yet; every tag is a prerelease.
2. Start DSH WSL. The orbital splash shows the real startup stages: WSL check,
   locating your `dsh`, backend start, token exchange.
3. The official WebUI appears as soon as the backend is ready. Change the
   distribution, port or isolation mode from the gear if needed.
4. When a new DeepSeek Harness release is published, use the pill in the status bar.
   The window names the installation manager/scope, executable and versions; copy the
   commands and run them in a WSL terminal, or press **Run in WSL console** when offered,
   then press **Check again**. DSH WSL has no automatic updater and never changes DSH
   without your action.

## Documentation

| | |
|---|---|
| [Packaging: Portable and Setup](docs/packaging.md) | artifacts, installer, CI |
| [Architecture](docs/architecture.md) | process model, supervisor, window composition |
| [Specification](docs/spec.md) | state machine, tray lifecycle, security rules |
| [Footer bar and settings](docs/footer.md) | the app-owned chrome |
| [Manual update](docs/update.md) | versions, commands, read-only inspection |
| [Upstream contract](docs/upstream-dsh-web.md) | how `dsh web` is started and verified |
| [Diagnostics and support](docs/diagnostics.md) | logs, profile, failure states |
| [Development](docs/development.md) | commands, tests, layout |
| [Evidence](docs/evidence/r02.md) | real acceptance runs with artifact and SHA-256 |

## Verification

CI runs typecheck, lint, unit tests (source-invariant and Electron-free logic), render
smoke tests of the app-owned surfaces, a real-screen paint probe and the Windows
packaging job. That job builds both variants from one commit, runs the profile probe on
both and silently installs and uninstalls only the Setup variant; it does not run the
Portable or installer GUI. Evidence records are split by what was actually run: the
older pre-rename real-host run is in [docs/evidence/r02.md](docs/evidence/r02.md), while
[docs/evidence/r09.md](docs/evidence/r09.md) and
[docs/evidence/r091.md](docs/evidence/r091.md) contain source, headless and paint-probe
evidence only (no real WSL or owner-desktop run). Current-candidate evidence, including
the native Windows/WSL2 acceptance and its limits, is in
[docs/evidence/r3-candidate.md](docs/evidence/r3-candidate.md). Source-level green checks
are never presented as a substitute for real host runs.

## License

MIT — see [LICENSE](LICENSE). No DeepSeek model weights and no official Windows
desktop binaries are redistributed.
