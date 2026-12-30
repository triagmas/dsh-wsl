# DeepSeek Harness update: manual commands and the optional WSL console (issues #12, #17; R1 update gate)

DSH WSL does not update the installation itself. When a newer release is published,
the footer pill opens a window that states the installed and the published version and
shows the exact commands. There are two ways to run them:

- **Run in WSL console** — one primary button runs *the same list* as one script in a
  visible `wsl.exe` window, so `sudo` asks for the password there and the output stays
  on screen. The app waits for the window to close, then re-reads the installation and
  says what changed.
- **copy and run it yourself** in a WSL terminal — always available, unchanged.

The window still asks for no password and has no password field: the console window
owns the prompt. DSH WSL never reads, stores or forwards a password, and it never
spawns `sudo` or `systemctl` itself — the script runs in the distribution, in a
window the owner can watch and close.

## What the button runs

The script is built by the pure `buildUpdateScript()` in
`src/main/core/update-console.ts` from the frozen snapshot's command list and launch
Node.js path, so the window shows exactly what will run. It refuses to build when a line
contains a quote or a newline, or when the log path is not absolute — neither can come
from the plan, so their presence means something else was built.

The script:

1. creates `~/.local/share/wsl-web-shell/update-<UTC>.log` and tees everything to it;
2. puts the directory of the **Node.js the app resolved** in front of `PATH` (see
   below) — this is the one environment line the app can verify before it runs
   anything;
3. when the plan escalates, asks for the password **once** (`sudo -v`) before it
   stops or installs anything: a refused password ends the run with the service
   untouched, instead of stopping it and then failing at the install;
4. echoes each command before running it (`$ sudo systemctl stop …`), so the window is
   readable after the fact without the log;
5. runs the commands in order and stops at the first failure;
6. when the list is `stop … install … start`, runs the **start line on every ordinary
   path** after a successful stop — normal exit and a failed install both end with the
   service started;
7. traps `INT`, `TERM` and `HUP` and tries the same start line from the `EXIT` trap, so a
   `Ctrl-C` keeps the console and can still trigger it. A closed Windows console can kill
   `wsl.exe` before the trap runs, so that path is best effort, see below;
8. exits with the first failing status, prints the exit code and the log path, then
   waits for **Enter** so the window stays open long enough to read. When the recovery
   start itself fails, the step-7 trap says the service is still stopped and prints the
   exact command to run in a WSL terminal, with the log path — it does not guess why.
   When the app has no usable Node.js directory, step 2 prints
   `note: node directory unknown, PATH unchanged` before the commands instead of
   leaving only `node: not found` in the middle of the run.

Step 2 matters because `wsl.exe --exec /bin/bash -c` starts **no login shell**: the
interactive `PATH` (a `~/.local/bin` shim, nvm, a distro profile script) is absent, and
an npm whose shebang is `#!/usr/bin/env node` then fails with
`env: 'node': No such file or directory`. The app already knows that Node.js from its
own start (`ResolvedRuntime.nodePath`), so it prepends exactly that directory and
nothing else; a path that is not an absolute, quote-free directory is not used.

Step 3 is also why the console may show one line that is not in the list the window
displayed: `sudo -v` only validates the password, it changes nothing.

## When the console cannot bring the backend back

Closing the console or pressing `Ctrl-C` means the script may be killed between
`stop` and `start`. The trap catches that, and it works whenever `sudo` can still
reach a terminal — `Ctrl-C` keeps the window, and within the timestamp window the
password is already cached.

Once the window is gone, however, `sudo` has no TTY to ask for the password, and
`systemctl start` fails; if the console was killed before the `EXIT` trap could run, no
recovery start is attempted at all. When the script survives long enough it prints
`Run this in a WSL terminal: sudo systemctl start <unit>` and the window says the
backend is not running; the app keeps retrying, but it will not start a unit it does
not own. **This is the main case the button cannot repair**, and it is why the window
states the caveat before the owner clicks it.

`eval "$(echo '<base64>' | base64 -d)"` carries the script into `bash -c`: base64
survives `wsl.exe` argument quoting, and the command substitution keeps stdin on the
console TTY. Piping into `bash` would replace stdin with a pipe and break both the
`sudo` prompt and the closing prompt.

The window is a real console because the script has to be interruptible and the
password prompt has to work. `windowsHide` is `false` on purpose and `detached` stays
off (beta.12: `detached` maps to `DETACHED_PROCESS` and breaks console behaviour).

## The app pauses while the console runs

While the console owns the backend, `Supervisor.suspendForUpdate(expected)` sets a
pause flag:

- inside the serialized pause, before any side effect, it revalidates the complete
  snapshot identity: for an attached backend the distribution, PID, start time, port,
  live process ownership and the live unit/scope from the cgroup, followed by a second
  process check; for an owned backend the PID, start time, port and a live ownership
  probe; for no backend that no owned/attached process exists, no saved record for this
  target is unresolved, and the port is free. A saved record whose process cannot be
  confirmed is reported as unconfirmed ownership: the update window offers a copy-only
  plan with no Run, and a pending or legacy no-backend snapshot is refused at the
  serialized pause before anything is paused, signalled, stopped or cleared. The
  record is re-read after the awaited probe: if it was replaced or removed while
  being checked, the operation fails closed, preserves a replacement record and
  never treats the target as absent. Only a definite gone/foreign probe for the
  exact checked record clears it; any mismatch or unknown probe is refused before
  any pause, signal or stop;
- the app stops the backend it started itself through the fail-closed
  `stopOwnedServer()` path — the console never kills a pid it did not start, and the
  plan no longer contains `kill <pid>; sleep 2`. Only an explicit probe proving the PID
  absent (`/proc/<pid>` gone or a zombie) is `gone`; a probe timeout, other nonzero
  exit, malformed report or spawn failure is `unknown`, keeps the ownership record and
  sends no signal. TERM/KILL are delivered by a guarded script that re-checks start
  time, state, command line, host and port immediately before the kill; a failed
  signal, a surviving process after KILL, or an uncheckable process leaves the proof
  in place, reports a terminal error and starts no replacement. A missing recorded
  start time is never substituted from a later probe, and stopping a launcher whose
  PID was never observed is only a best-effort request: without a recorded Linux PID
  the handle can be cleared only on explicit startup-failure evidence from the
  launcher (a confirmed spawn failure with no child PID, or the wrapper's documented
  pre-`exec` failure status before any PID was announced). A pre-stop launcher
  disconnect without that evidence or a close caused by `stop()` is unverified
  termination, so the handle and proof stay and Retry does not start a second backend
  beside it; a PID announced before the close is adopted and checked by the fail-closed
  probe. Attached or foreign processes never receive a signal, and
  clearing a record touches only the record naming the stopped PID;
- recovery, health checks, hand-back and the distribution keepalive re-arm all stay
  quiet. Left running, the supervisor would read the unit stop as a lost backend and
  start its own from the files npm is replacing (the beta.6 `EADDRINUSE` bug).

The pause starts inside the same `try` as the console, so `resumeAfterUpdate()` runs
even when suspending itself throws: a flag left set would keep recovery away from the
backend for the rest of the session. Resume runs on every outcome, including a console
the owner closed early: it clears the flag and goes through the ordinary bring-up path,
which re-attaches to the restarted unit or starts an app-owned backend again. A failure
there is logged, not escalated — the owner already sees the console result.

Only where the app can stop and start the backend itself does the button appear: an
**app-owned** backend, a **proven absent** backend, or an attached backend with a
discovered **system** unit. A saved backend whose process could not be confirmed, a
hand-started backend and a **user** unit stay copy-only, because the app cannot stop
them safely. A prefix that is not writable by the owner also stays
copy-only: its install line runs under `sudo`, while the package layout was proven only
in the unprivileged context, so the app does not claim the target is proven after
escalation.

## What the window shows

| Fact | Source |
| --- | --- |
| Installed version | `dsh --version` of the executable the launcher uses |
| Available version | informational GitHub releases lookup (18 h cache) |
| Distribution | the selected WSL distribution |
| Executable | the resolved `dsh` path |
| Install scope | npm/pnpm global prefix and whether it is user or system-wide |

When the installed version is already the published one, the window says so and
shows no command. A **downgrade is never offered**: when the published version is
older than what is installed (prerelease, local build, channel change) the window
says the installation is already newer.

**Check again** runs a fresh read-only inspection and release lookup. After a console
run the window re-reads the installation and reports the console exit code, the
installed version, the log path and, when the snapshot knows both the previous
installation and the target, the one line that installs the previous version again.
Success is decided by the version read afterwards from the
**exact executable and real path** the snapshot inspected — another `dsh` appearing
first on `PATH` cannot make a failed update look successful. It is not decided by the
exit code: a console the owner closed reports a signal, and npm can fail after writing.

Every probe shown by the window carries a `confirmationId`: the SHA-256 of an
immutable target snapshot (distribution, `dsh` path and real path, manager binary,
prefix, package directory, target version, backend kind/distribution/PID/start
time/port/unit and scope, command list and launch parameters). Pressing **Run in WSL console** sends that id
with the displayed list. The app waits for any settings save already in flight,
re-captures the live target, and refuses any difference field by field before the
supervisor is paused, the backend is stopped or the console starts; the window then
shows the refreshed plan for a new confirmation. Settings saves and supervisor
operations (Restart, Retry, Authorize) are serialized with the run: earlier ones
finish before the comparison, those requested while the run is active are refused.

What the result says about the **backend** comes from the supervisor's own state
(`supervisor.getStatus().state`) read after the resume, never from the version:
`READY` or `HIDDEN_IN_TRAY` means it is running again, anything else is reported as
"not running yet (RECOVERING)" together with the fact that the app keeps retrying.

## The commands

The plan is built by the pure `buildManualUpdatePlan()` in
`src/main/core/manual-update.ts`. The browser process never executes it.

| Situation | Commands | Console button |
| --- | --- | --- |
| the owner's systemd **system** unit runs the attached backend | `sudo systemctl stop <unit>`, the exact install command below, `sudo systemctl start <unit>` | yes |
| a **user** unit runs it | `systemctl --user stop <unit>`, install, `systemctl --user start <unit>` | no, copy-only |
| the attached backend was started by hand | install only, plus "stop the backend by hand before running this command" | no |
| the backend belongs to DSH WSL | install only — the app stops its own backend before the console runs | yes |
| no backend is running | install only | yes |
| the prefix is not writable by the owner | same commands with the install under `sudo env "PATH=$PATH" …` | no, copy-only (target under sudo is unproven) |
| the manager is pnpm | `"<pnpmPath>" add -g --global-dir "<globalDir>" @deepseek-ai/dsh@<version>` | as above (except an unwritable prefix) |
| the manager, installed version or target is unknown | no command, only an explanation | no |
| the published version could not be checked | no command: the cached target is not presented as current | no |

The install command is bound to the inspected installation:
`"<managerPath>" install -g --prefix "<prefix>" @deepseek-ai/dsh@<version>` for npm and
`"<managerPath>" add -g --global-dir "<globalDir>" @deepseek-ai/dsh@<version>` for pnpm
(`<globalDir>` is derived from pnpm's `<globalDir>/<store-major>/node_modules` root). A
bare command is never used, because it would install into whatever prefix the owner's
own terminal resolves. The manager binary is attributed only when the resolved `dsh`
lives inside the package directory of the prefix that manager reports (or, for issue
#55, inside a known npm global prefix after a Node.js reinstall); otherwise the plan
shows an explicit explanation and no command. Paths with spaces are accepted and
always quoted; quotes, shell metacharacters, control characters, `..` and ambiguous
segments are rejected. When the prefix is not writable by the owner, the install line
itself is escalated (`sudo env "PATH=$PATH" "<managerPath>" …`) and the description
says so — that is part of every pending branch, not only the system-unit one. Because
that target was proven only in the unprivileged context, the app disables the console
Run button for unwritable-prefix plans and keeps the exact commands for manual copy
into a WSL terminal.

`npm install -g` and `pnpm add -g` are the only install forms. The target must be an
exact version: ranges, tags and anything a shell could interpret are refused. A unit
name is shown only when it is a valid `.service` name discovered read-only from
`/proc/<pid>/cgroup`; the app never invents one.

The installed version means what the inspected executable reports, not a cached
status field. A version that cannot be read is reported as unknown, and no command
is shown.

## What is still read from the distribution

The inspection script in `src/main/wsl/inspect.ts` is launched as
`wsl.exe -d <distro> --exec /bin/sh -c <script> <args…>` with validated positional
operands. It only reads:

1. the executable a login shell resolves, the minimal `--exec` path, or the
   configured path;
2. `readlink -f`, the package directory and `package.json` identity;
3. `npm prefix -g`, proof of the exact target with `npm root -g --prefix <prefix>`,
   `pnpm root -g` confirmed with `pnpm --config.global-dir=<global-dir> root -g`, and
   whether the prefix is writable. Standard npm and pnpm locations and every `PATH`
   directory are tried. npm is attributed only when the package directory is exactly
   `<prefix>/lib/node_modules/<pkg>`, the `root -g --prefix` answer resolves to
   `<prefix>/lib/node_modules`, and `readlink -f` of the executable lands inside that
   package; a package under `<prefix>/node_modules` is rejected as ambiguous. pnpm is
   attributed only when the reported root is `<global-dir>/<store-major>/node_modules`,
   that exact `--config.global-dir` query confirms it, and the executable lands inside
   `<root>/<pkg>`; an empty or mismatched answer is refused. Every query's exit status
   is preserved before CRLF normalization: a nonzero `prefix -g`, `root -g --prefix`
   (including the issue #55 fallback), `pnpm root -g` or `--config.global-dir` proof
   query is refused even when its stdout names the expected path. When the npm prefix no
   longer contains the package (a Node.js reinstall moves it, #55), the known npm
   global prefixes `~/.local`, `/usr/local`, `~/.npm-global` and `/usr` are tried only
   after the reported pnpm root, and a candidate counts only when the exact npm binary
   proves `<prefix>/lib/node_modules` and the package plus `readlink -f` land inside
   it. The reporting manager binary path (`managerbin`) is printed and its basename is
   validated together with prefix and package directory;
4. `/proc` for other processes running from the same real path;
5. the versions reported by the app executable and by the login-shell executable.

The systemd unit is discovered separately, also read-only, from the attached
backend's cgroup. Failure to identify a unit is not an error: the window then shows
the install line and asks the owner to stop the backend by hand.

## Windows and IPC

| Surface | File | Notes |
| --- | --- | --- |
| update window | `src/update/confirm.html` | 640×620, modal, non-resizable, `sandbox: true`, CSP `default-src 'none'` |
| bridge | `src/preload/update.ts` | `probe`, `recheck`, `run`, `close` |
| console runner | `src/main/wsl/console.ts` | `wsl.exe -d <distro> --exec /bin/bash -c …`, `windowsHide: false`, no `detached` |
| script and result | `src/main/core/update-console.ts` | pure: script text, log path, result verdict |

Channels: `footer:open-update`, `update:probe`, `update:recheck`, `update:run`,
`update:close`. All go through the existing trusted-sender guard, and only one console
run can be in flight at a time. The page performs no network I/O and has no password
field.

`update:run` carries the **confirmation id of the rendered snapshot and the command
list the page is showing**. The main process does not run the list it receives as a
source of truth: it re-captures the complete live target (installation, provenance,
published version, backend identity, unit, commands, launch parameters), compares it
field by field with the confirmed snapshot and refuses any difference before the
supervisor is paused, the backend is stopped or the console starts. The page then
re-reads the installation and asks for confirmation again instead of running something
the owner never saw. The console and post-check use only values from the confirmed
snapshot (distribution, commands, Node.js path and exact executable/real path), and
settings saves and supervisor operations are serialized with the run.

Per-line **Copy**, **Copy all** and the rollback line use the clipboard API with a
selection-based fallback; each copied line is announced through an `aria-live` region.

## Out of scope (deliberately)

The beta.11 in-app updater was removed and does not come back this way: no verified
snapshot, no journal, no automatic rollback, no sudo helper, no password dialog, no
`systemctl` call from the app, no user-unit management. The console runs a short
script the owner can read in the window; going back is one copied install line.

## Verification

- `tests/update-console.test.ts` — script text (log, tee, echo, first-failure status,
  `sudo -v` before the stop, `PATH` from the resolved Node.js, start-after-stop, the
  traps), refusal of quote/newline log paths, result verdicts by supervisor state
  (success, unchanged, console never started, version unreadable, backend unknown),
  plan gate and the stale-window guard.
- `tests/update-console-script.test.ts` — the generated script **executed** with fake
  `sudo`/`systemctl`/`npm`: password first, service untouched on a refused password,
  start after a failed install, start from the trap when the window is closed, and a
  `#!/usr/bin/env node` npm failing without the `PATH` line and running with it.
- `tests/console-update-runner.test.ts` — console argv, base64 encoding, no
  `detached`, `windowsHide: false`, exit/error handling.
- `tests/manual-update.test.ts` — exact-version guard, downgrade refusal,
  manager-specific install line, canonical npm package root and manager basename,
  npm/pnpm privileged fixtures, root escalation for an unwritable prefix, console Run
  disabled when the target is only proven under sudo, stop/install/start order,
  console availability per backend and scope.
- `tests/supervisor.test.ts` — pause suppresses recovery, health checks and the
  keepalive re-arm; resume brings the backend back; a changed owned backend identity
  is refused before any pause or signal; cold boot preserves an unprobeable record.
- `tests/r1-p1-1-attached-identity.test.ts` — full attached backend identity capture
  and live revalidation at pause: positive run, changed unit/scope, start time,
  distribution, and unknown probe all end-to-end through the update session.
- `tests/update-target.test.ts` — immutable full-target snapshot, per-field stale
  rejection (including distro/backend/unit/launch parameters), forged list refusal,
  settings-race serialization, one stable run and lock release.
- `tests/p1-3-stop.test.ts`, `tests/p1-3-signal-script.test.ts`,
  `tests/gateway-outcomes.test.ts` — fail-closed stop: probe timeout/unknown,
  signal error, KILL survival, PID reuse, foreign process no-signal, matching-record
  cleanup, cold-boot persisted record on several ports, missing start time, persisted
  present→unknown repeat probe with repeated Retry, stop-induced Windows launcher close
  without a PID, pre-stop launcher disconnect without an observed PID, explicit
  startup-failure evidence for a failed launch, an announced PID adopted for a
  fail-closed probe, guarded signal script executed against a disposable process, and
  gateway exit-code mapping and startup-failure classification; the unavoidable
  `/proc` check-to-kill window is documented.
- `tests/inspect.test.ts`, `tests/inspect-script.test.ts`, `tests/managed.test.ts`,
  `tests/dsh-locate.test.ts`, `tests/r09.test.ts` — read-only inspection, packaged
  manager/prefix/containment discovery (npm and pnpm canonical root proof, multiple
  prefixes, spaces, issue #55 fallback proof, nonzero manager query exit statuses for
  npm, the fallback and pnpm), unit discovery, provenance.

A real update of the owner's WSL installation is still an owner step: these tests
cover the script, the decisions and the window. The Windows console itself is only
exercised on a real desktop, never in CI. bash runs on Linux and macOS; the executed
script test is skipped on Windows.
