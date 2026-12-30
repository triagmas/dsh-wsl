# R3 candidate evidence

**Status: REWORK #1 SUBMITTED — awaiting independent Dot verdict; not stable-ready.**

Rework #1 addresses the previous blocking findings and the non-blocking attached-keepalive
finding with source changes and a native Windows/WSL2 acceptance matrix on the built
Electron main bundle. The candidate has not been merged, tagged, released or declared
stable. Packaged portable/installer runtime remains **BLOCKED / NOT_RUN** (C: profile
contract, unchanged). The final docs-only HEAD and its GitHub Actions run are recorded in
PR #69 and issue #68.

- Base (`main`): `9ff58f1cf2a0f03ea6ff2df6e47f8a91cf0647ea`
- Branch: `feat/r3-stabilization`; source commit: `bd3c3ed56cbfe1e7e3aac7efee7e79fe49404471`
  (15 files, +1275/-165). Only docs/evidence, README.md and README.ru.md were changed
  after it; `ROADMAP.md` was not modified.
- Previous candidate head: `a97a956ad2f448a3a2ba3d075fa9bbffbae1db0b` (independent review
  blocked it; previous evidence retained below as history).
- Scope: R3 rework #1 (B1–B4), Actions artifact deletion and upload guard, native
  Windows/WSL2/Electron acceptance, Linux/Windows verify, packaging, dependency advisories,
  secret scan.
- Boundaries kept: Windows work only on F:; isolated `out/r3-*` checkouts, test profiles,
  WSL fixtures and runtime caches; no C: writes, no live DSH install/update/stop, no live
  DSH or audio changes, no real user profile, no real credentials, no global settings, no
  paid API/CI, no merge/tag/release. The pre-existing live keepalive process was not touched.

Environment: WSL2 `Ubuntu 26.04.1 LTS`, kernel `6.18.58.1-microsoft-standard-WSL2`,
Linux Node `v22.23.5`, npm `10.9.9`. Windows 11 Pro `10.0.26300`, Windows Node
`v24.22.2`, npm `12.2.3`. Native checkout on `out/r3-native` (F:); Electron `45.2.3`.
Native tests use a synthetic loopback `dsh` mock and isolated loopback ports; no real DSH
installation was used. The synthetic mock cookie `issuedAt` is placed 5 s in the recent
past in the test fixture because the WSL clock led the Windows clock by about 200 ms
during one recovery run; this is a fixture clock-skew fix, not a product change.

## Previous review findings and rework outcome

| # | Previous finding | Fix in source commit `bd3c3ed` | Native rework evidence |
|---|---|---|---|
| B1 | **HIGH / blocking (P1-3):** Tray Quit exited the app but the app-owned backend died with it. | New detached GUI helper (`src/main/wsl/detached-helper.ts`) owns a hidden, non-`detached` `wsl.exe` child, relays output, tolerates broken parent pipes, keeps the child after parent exit, and kills it only on `STOP`. Gateway launches the backend through this helper and sends `STOP` before stopping; relaunch adopts the exact recorded Linux PID/start time. Keepalive is marked and tracked by Linux PID plus Windows helper PID. | Owned phase 1: after Quit the backend is alive at 2 s, 7 s and 20 s with the same PID, start time, port and `starts=3`; helper is alive and hidden; app is gone. Phase 2: relaunch logs `found the app-owned backend` and `reusing app-owned backend` for the exact identity; helper is reused without a duplicate; a second Quit preserves it for 15 s. External attached Quit also preserves the external backend and candidate keepalive. |
| B2 | **HIGH / blocking (P2-1):** Trusted microphone consent dialog was never reached because real Electron origin details carried a trailing slash. | `isExactActiveOrigin` accepts exactly the active origin or that origin with a trailing slash for requesting/security/embedding origins; all other origin checks are unchanged. Added shape-faithful native-shape tests. | Owned phase 1: deny shows one dialog and returns `NotAllowedError`; trace shows `requestingUrl` and `securityOrigin` with trailing slash and `called-back`; allow shows one dialog and returns `granted`; a second allow shows no dialog and returns `granted`; reload revokes consent and returns to deny with one new dialog. Cross-origin iframe/frame permission denials still pass; camera denial is device-absent (`NotFoundError`) and is not counted as a permission-denial proof. |
| B3 | **LOW / non-blocking:** attached keepalive liveness checked a Linux PID with Windows `process.kill`, causing false 10 s warnings. | Keepalive state is `{linuxPid, windowsPid}`; Linux liveness of the attached keepalive is checked inside WSL, and the Windows helper fallback is used only when no Linux PID can be resolved. Keepalive wrapper is marked (`DSH_WSL_KEEPALIVE=1`) and prints its PID marker; the finder requires the sleep arguments and marker. | External run: candidate keepalive had distinct Linux PID and hidden Windows helper; 25 s of health ticks produced no false warning and no re-arm; killing only the Linux keepalive was detected and re-armed exactly once with a new Linux PID/helper; the external backend PID and `starts=1` did not change. |
| B4 | **MEDIUM / blocking:** a terminal error on first launch or in an open window could hide the splash/error overlay. | `shouldActivateSplash` activates when the main window is visible or the user has not been shown a window yet; hidden-in-tray errors create/show no visible splash. `showSplash` no longer hides an existing overlay on a non-activating status update. | First-run missing-`dsh`, first-run session-expired, open-window terminal error and foreign-listener first-run all show a visible and focused splash with the terminal message; hidden-in-tray error shows no visible window and does not steal focus, and Tray Open then shows and focuses the overlay. |

All four findings are closed on the rework source commit; none is marked closed based
only on unit tests. The final independent verdict is still pending.

## Actions artifact deletion and CI upload guard

- Deleted exactly eight Actions artifacts on the two runs of the previous candidate head
  `a97a956`: artifact IDs `18211120481`, `18210750204`, `18209143320`, `18209123243`,
  `18209818438`, `18209658432`, `18209524365`, `18209143360` on runs `52676516378` and
  `52676614661`. Both runs now report `total_count: 0`, and direct GET for each artifact
  ID returns 404. Run and job logs and local F: artifacts were left untouched.
- `.github/workflows/ci.yml`: `push` runs only for `main`; `workflow_dispatch` has a
  boolean input `upload_artifacts` defaulting to `false`; all four
  `actions/upload-artifact@v4` steps are guarded by
  `github.event_name == 'workflow_dispatch' && inputs.upload_artifacts == true`.
  Checks, reports and logs remain enabled. YAML was validated locally: 4 upload steps,
  4 guarded steps. No automatic push or pull_request run uploads artifacts; no manual
  dispatch was performed for this rework.

## Gate results

The source/test tree at `bd3c3ed` was verified on Linux; the same built tree was used for
the Windows verify, dist and native Electron runs before the docs/README-only commit.

| Gate | Result | Evidence |
|---|---|---|
| Linux `npm run verify` (default locale) | **PASS** exit 0 | 43 test files passed; 630 tests passed, 0 failed, 0 skipped; typecheck/lint/build pass; docs check 15 files, 64 links, 0 problems |
| Linux `LC_ALL=C npm run verify` | **PASS** exit 0 | same: 43 files, 630 tests passed, 0 failed, 0 skipped; docs 15/64/0 |
| Native Windows `npm run verify` (Node 24.22.2 / npm 12.2.3, F:) | **PASS** exit 0 | 43 files: 39 passed, 4 skipped; 630 tests: 563 passed, 67 skipped (POSIX-only cases), 0 failed; typecheck/lint/build/docs pass; docs 15/64/0 |
| Windows `npm run dist` on F: (`--publish never`, unsigned) | **PASS** exit 0 | `release/win-unpacked`, portable and setup EXEs; asar 35 entries, no `dist/test/**`, no `.map`, no `node_modules`; local dist does not write `SHA256SUMS.txt` (CI workflow does) |
| Linux `npm run smoke:headless` | **PASS** exit 0 | 6 checks (main start, unreachable wsl.exe, no fatal bootstrap, no unhandled rejection, no uncaught exception, shutdown path) |
| Linux `npm run chrome:smoke` | **PASS** exit 0 | 48 checks (tray, settings, update window, splash sign-in form, turn observer) |
| Linux `npm run composition:smoke` | **PASS** exit 0 | 31 checks (composed WebUI view, cookie reuse, layout, popover, teardown) |
| Linux `npm run paint:probe:xvfb` | **PASS** exit 0 | 5/5 painted variants |
| Packaged portable/installer runtime | **BLOCKED / NOT_RUN** | `--profile-probe` on the packaged binary still resolved `appData` under the C: user profile and `userData` under `%APPDATA%\wsl-web-shell` on C: even with `APPDATA` overridden to F:, so packaged launch was not attempted (would write C:). Installer install/uninstall runtime NOT_RUN. Static asar/hash checks only. |
| Dependencies (`npm audit --json` fresh, no `--fix`) | **FINDINGS, exit 1** | 27 vulnerabilities: 14 critical, 2 high, 11 moderate, 0 low/info; `prod: 1` (root package only; there are no runtime npm `dependencies`), 444 dev/optional/peer. See applicability below. |
| Secret scan | **PASS** | Synthetic fixture tokens/cookies were absent from app and mock logs; tracked diff, evidence and docs contain no real tokens, cookies, user paths or raw logs. Secrets existed only in disposable `/tmp` fixtures and were redacted from evidence. |

## Native acceptance matrix (redacted)

Driver and mock files are test-only under gitignored `out/`; no product file is changed by
the acceptance runs. Test profiles used F:; WSL fixture directories were mode `700` and
synthetic state `600`; no C: writes. All checks run the built main bundle from the source
commit plus Electron on Windows against WSL2 and a synthetic loopback mock; they are not
packaged-binary runs.

| Native case | Checks | Result |
|---|---:|---|
| Owned backend, phase 1 (startup, B1/B2, tray, restart, recovery, read-only update plan, profile bounds/redaction) | 19/19 | **PASS** |
| Owned backend, phase 2 (adopt surviving exact backend/helper, second Quit, candidate cleanup) | 4/4 | **PASS** |
| External attached backend (B4 first-run sign-in, B3 candidate keepalive identities/stability/re-arm, attached Quit survival, cleanup) | 7/7 | **PASS** |
| Foreign listener on profile port | 3/3 | **PASS** |
| B4 first-run missing `dsh` | 2/2 | **PASS** |
| B4 open-window backend error | 3/3 | **PASS** |
| B4 hidden-in-tray backend error and Tray Open | 5/5 | **PASS** |
| Manual update window with mock npm | 5/5 | **PASS** |
| **Total** | **48/48** | **PASS** |

Detailed observations:

- **Owned phase 1:** tray labels (`Focus window`, `Status: Connected`, `Restart WebUI`,
  `Settings…`, `Quit`), hidden helper and hidden `wsl.exe` with MainWindowHandle 0, main
  window visible (width 1281), WebUI marker `R3_MOCK_WEBUI_OK`, `document.cookie` empty
  (HttpOnly), footer READY, cross-origin iframe notifications/media/geolocation denied,
  main-origin notifications/geolocation denied and camera `NotFoundError`. B2 microphone
  deny/allow/consent-reuse/reload-revocation all satisfy the trace and dialog counts
  described above. `window.open` is null and top-level cross-origin navigation is blocked
  with a `navigation blocked` log entry. Close-to-tray hides; Tray Open restores focus.
  A real second launch exits with code 0 in about 2.4 s, leaves the primary window
  visible and `starts=1`. Tray Restart replaces the backend PID (starts 2); killing the
  mock triggers recovery to a new PID (starts 3) with the old helper gone and a new hidden
  helper. Read-only update plan shows installed `0.2.1-rc.5`, target `0.4.1-alpha.1`,
  manager unknown for the mock path, `commands: []`, `runAvailable:false`, Run hidden and
  backend unchanged. Quit leaves the owned backend alive at 2/7/20 s with the same PID,
  start time, port and starts, helper alive and hidden, app gone and launch script exited.
- **Owned phase 2:** relaunch adopts the exact surviving backend PID/start identity and
  `starts=3`, logs `found the app-owned backend` and `reusing app-owned backend`, reuses
  the existing hidden helper without a duplicate, and a second Quit keeps both alive for
  15 s. Cleanup kills only the candidate backend; the helper exits; the live pre-existing
  keepalive remains alive.
- **External attach:** first run with a profile previously attached to an external
  backend ends `session-expired`; the splash is visible and focused at width 440 and the
  log records the session expiry. Submitting the synthetic `dsh web:` line through the
  splash form reaches the app, logs `external backend re-authorized with a pasted startup
  URL` and `attached to the running backend`, shows tray status
  `Connected — not managed`, keeps `starts=1` and the same external PID. The candidate
  keepalive has distinct Linux and Windows helper identities, is the only marked sleep,
  and 25 s of health ticks produce no false warning or re-arm. Killing only the candidate
  Linux keepalive is detected and re-armed once with a new Linux PID and helper; the
  external PID and `starts=1` do not change. Attached Quit keeps the external backend,
  candidate keepalive and helper alive for 15 s with the app gone; cleanup removes only
  candidate processes and leaves the live pre-existing keepalive alive.
- **Foreign listener:** a non-DSH Python HTTP server on the profile port returns HTTP 200
  before and after refusal; the app ends `port-collision` in about one second with no
  attach, spawn or signal, no `external-backend.json` and no `mock.log`; the first-run
  splash is visible and focused. The listener PID and start time are unchanged after
  refusal and Quit, and its port is released only by test cleanup.
- **B4 first-run/open/hidden:** missing `dsh` shows `dsh-missing` with a visible, focused
  splash; open-window backend exit shows a visible, focused overlay with the terminal
  message; hidden-in-tray backend exit leaves all windows hidden and unfocused, and Tray
  Open then shows and focuses the overlay. No focus stealing while hidden.
- **Manual update window with mock npm:** the mock installation is reported as npm user
  prefix `/tmp/r3-rew-update/prefix`, installed `0.2.1-rc.5`, target `0.4.1-alpha.1`,
  one exact install command, `runAvailable:true`, rendered in the real update window.
  A wrong confirmation id and a command list altered to `@deepseek-ai/dsh@9.9.9` are both
  refused with `the update window is out of date; check it again`; backend PID/start/starts,
  version, npm calls and update logs are unchanged. The valid run is started by clicking
  the window's real Run in WSL console button. Log order shows pause, stop of the old PID,
  the mock npm install, resume, a cold-started new backend with a new PID/start
  (`starts=2`, version `0.4.1-alpha.1`) and `console update finished: code=0 success=true
  installed=0.4.1-alpha.1 backend=READY`. The window shows `Updated`, the installed message
  and the log path; the rollback line stays hidden on success; after re-probe the window
  shows installed `0.4.1-alpha.1` and state `installed`. The generated update log contains
  the target install and `exit code: 0`; only that generated log was removed afterwards,
  leaving three pre-existing logs untouched. Candidate backend cleanup leaves the live
  pre-existing keepalive alive.
- Not run: real live DSH installation/update or systemd/sudo commands (forbidden by scope;
  only a synthetic mock npm and mock DSH were used); real microphone capture; packaged
  portable/installer normal launch (blocked by C: profile resolution); installer
  install/uninstall runtime; code signing; real WSL/DSH version compatibility. No
  real-backend compatibility or packaged-runtime pass is claimed.

## Dependency audit applicability

Fresh `npm audit --json` exits 1 with 27 advisories: 14 critical, 2 high, 11 moderate.
The project has no runtime npm `dependencies`; `prod: 1` is the root package. All 27
advisory chains belong to build, test, lint or packaging tooling (for example
`electron-builder`, `app-builder-lib`, `@electron/rebuild`, `@electron/universal`,
`cross-spawn`, `tar`/`node-gyp`, `eslint`/`@typescript-eslint`, `vitest`/`vite`,
`minimatch`, `semver`). The shipped `app.asar` contains only `/dist/**` and
`/package.json`, with no `node_modules`, so those dev-only packages are not shipped in the
application payload; this is not a claim of zero CVEs. Electron itself is not audited by
`npm audit`. The build/package chain uses pinned dev dependencies and fixed trusted inputs;
no blind mass dependency upgrade was performed.

## Artifacts (F:, unsigned)

Built from source commit `bd3c3ed` with `npm run dist` on F:; artifacts are gitignored
under `out/r3-native/release` and not published. Hashes are for this local build; CI and
another build may differ. Local dist did not create `SHA256SUMS.txt`; the CI workflow does.

| Artifact | Bytes | SHA-256 | Authenticode |
|---|---:|---|---|
| `DSH-WSL-0.1.0-beta.19-x64-Portable.exe` | 102413471 | `6760a5a2a60b67f951b0a995b04250a6b5d4f6bc620cf48ea9d5415436c97093` | NotSigned |
| `DSH-WSL-0.1.0-beta.19-x64-Setup.exe` | 102579421 | `191a7a5cf4c2bbdcf6d7d88f3484355a91040be0b2c554f2267a9b2be4ff5c8b` | NotSigned |
| `win-unpacked/DSH WSL.exe` | 249832448 | `9bcbc8ab402c636bdd7426043f1d2ceedcbafdfef77555fbee493b47a22db78e` | NotSigned |
| `win-unpacked/resources/app.asar` | 394586 | `8743b82808842e29cc72c912cf6a1552bdc5206446b674785675b6975eb0f990` | n/a |

`app.asar` has 35 entries (`/dist/**`, `/package.json`); no `dist/test/**`, no `.map`, no
`node_modules`. Unsigned artifacts are not signed by having a SHA-256; signing and stable
vs next beta remain owner decisions.

## Nine-finding matrix

| ID | Status on rework #1 | Evidence |
|---|---|---|
| P1-1 | **PASS** (mock npm native flow; no real install) | R1 update tests green; native read-only plan and mock-npm pause/stop/resume run succeeded; stale/confirmation mismatch rejected before side effects |
| P1-2 | **PASS** (source/unit; no real install) | R1 regression suite green; native mock plan names only the exact npm prefix command; no global npm/pnpm invoked on the real system |
| P1-3 | **PASS** (native owned + external + foreign) | Owned Quit survival and exact adoption; external backend never signalled; foreign listener never signalled or adopted |
| P2-1 | **PASS** (native trusted permission flow) | Microphone deny/allow/consent-reuse/reload-revocation with real Electron origin details; cross-origin denials preserved; camera device-absent noted |
| P2-2 | **PASS** | Startup/refresh/re-auth token exchanges returned 200; no token, query token or cookie in app/mock logs |
| P2-3 | **PASS** | Isolated F: profiles, mode `700`/`600` fixture dirs, no foreign-root writes; userData/log paths bounded and redacted in evidence |
| P2-4 | **PASS** | Bounded output/redaction tests; synthetic tokens/cookies absent from app and mock logs; secret scan clean |
| P3-1 | **PASS** | `tests/wsl-args.test.ts` pins `LC_ALL=C`; Linux verify passes under default and C locale (630/630 each) with no global locale change |
| P3-2 | **PASS (docs; independent verdict pending)** | README/README.ru banners accurately label rework #1 as awaiting independent review and not stable-ready; evidence rewritten; docs check passes; no `ROADMAP.md` change |

## Residual limitations and next action

- Independent Dot verdict is pending. Do not merge as stable-ready, tag, release or
  publish. Rework #1 is a candidate repair, not an acceptance verdict.
- Packaged portable/installer runtime remains **BLOCKED** by the C: profile contract:
  packaged `appData`/`userData` resolve under the C: user profile even with `APPDATA`
  overridden to F:; normal packaged launch was not performed to avoid C: writes.
- Not proven even with this rework: real DSH version compatibility; real npm/pnpm updates,
  systemd units or sudo paths; real microphone capture; packaged runtime; installer
  install/uninstall; code signing. The update flow was proven only with a synthetic mock
  npm and mock DSH. Keepalive evidence now includes a candidate-spawned keepalive in the
  external attach run; the pre-existing live keepalive was never modified.
- Next action: wait for the independent Dot verdict on the final HEAD recorded in PR #69.
  If accepted, the owner separately decides on merge/signing/packaged-runtime handling;
  if not, address findings in a further rework round and re-run the exact-HEAD matrix.
