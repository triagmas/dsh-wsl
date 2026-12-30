# R3 candidate evidence

**Status: BLOCKED — not ready for a stable verdict.** Source-level gates and the two P3
items pass, but native Windows/WSL2/Electron acceptance found blocking regressions in
previously accepted behavior. The candidate must return for a repair round before the
owner/independent release gate.

- Base (`main`): `9ff58f1cf2a0f03ea6ff2df6e47f8a91cf0647ea`
- Branch: `feat/r3-stabilization`; source commit: `5c9a61e59b08177003ab80592891f95a0ad91625`
  (P3-1 test fix and P3-2 docs). This evidence/status commit and the exact final HEAD are
  recorded in the PR body and issue #68. Only `docs/**` and `ROADMAP.md` were added after
  the source commit; no source or test file changed after `5c9a61e`.
- Scope: P3-1, P3-2, full R1/R2 regression, native Windows/WSL2/Electron acceptance,
  applicable smokes/packaging, dependency advisories, secret scan.
- Boundaries kept: Windows work only on `F:`; isolated `out/r3-*` checkouts, test
  profiles, WSL fixtures and runtime caches; no C: writes, no live DSH install/update or
  stop, no real user profile, no real credentials, no global settings, no paid API/CI,
  no merge/tag/release.

Environment: WSL2 `Ubuntu 26.04.1 LTS`, kernel `6.18.58.1-microsoft-standard-WSL2`,
Linux Node `v22.23.5`, npm `10.9.9`. Windows 11 Pro `10.0.26300`, Windows Node
`v24.22.2`, npm `12.2.3`. Native checkout on `F:\...\out\r3-native`; Electron `45.2.3`.

## Findings

B1, B2 and B4 block the candidate. B3 is a separate, non-blocking attached-backend
defect. All are observed on the candidate source commit with a real Electron main
process running the built main bundle on Windows against a synthetic loopback `dsh`
mock. The automated suite is green, so these are native-integration defects, not test
failures.

| # | Severity | Finding | Evidence |
|---|---|---|---|
| B1 | **HIGH / blocking (P1-3 lifecycle regression)** | **Tray Quit does not leave the app-owned backend running.** After Quit the mock Linux process is dead at 2 s and 7 s, its port is free and `starts` did not change; the app logs `backend left running` and exits 0. The next start finds the recorded PID gone and drops its record. | Final owned run: mock `pid=305166`, `aliveAt2s=false`, `aliveAt7s=false`, port 39301 free, `starts=3` before and after (`final-owned/evidence/driver.json`). Root cause: `wsl.exe` is spawned non-`detached` (`src/main/wsl/gateway.ts:372-376`), and a native experiment confirmed a non-detached `wsl.exe` child dies with its Electron parent, while `detached: true` survives but loses stdout capture and contradicts the visible-console constraints/tests (`tests/gateway-keepalive.test.ts:38-56`). |
| B2 | **HIGH / blocking (P2-1 native regression)** | **Trusted microphone consent dialog is never reached.** The real Electron request handler is called with the trusted main-frame audio details, then returns `false` immediately; no dialog is shown and the app never logs `microphone permission requested`. Both deny and allow runs fail (`NotAllowedError`). Cross-origin iframe, notifications, geolocation and camera denials pass. | `final-owned/evidence/driver.json` permission trace: request `{isMainFrame:true, mediaTypes:["audio"], requestingUrl:"http://127.0.0.1:39301/", securityOrigin:"http://127.0.0.1:39301/"}`; `stage:"called-back", result:false`; `dialogCount=0`. The active origin is `http://127.0.0.1:39301` (no trailing slash); `src/main/core/navigation.ts:147-148` compares `details.securityOrigin` to `activeOrigin` with strict equality, so every real Electron request fails `trustedPermissionDetails`. Unit tests used a slashless `securityOrigin` and missed the native shape. |
| B3 | **LOW / non-blocking (attached keepalive liveness check)** | **Keepalive liveness check uses a Linux PID against the Windows host.** While attached, every healthy 10 s tick logs `the session holding the distribution open is gone (pid=602); re-arming it`, then immediately re-finds the same keepalive (`the distribution is kept open while attached (keepalive pid=602)`). No duplicate keepalive is spawned. | Final external run log: warnings at 03:58:30, 03:58:40, 03:58:50, 03:59:00 with the same PID 602; `sleep 2147483647` was alive throughout. `find` returns the Linux sleep PID (`gateway.ts:628-640`); `supervisor.ts:1766-1771` checks it with Windows-local `process.kill(pid, 0)` (`supervisor.ts:35-42`). The re-arm finds the existing sleep, so this is log noise plus an extra WSL probe every 10 s, not a duplicate spawn and not a Quit-survival failure. In this run PID 602 was a pre-existing keepalive owned by the already-running installed DSH WSL app (its Windows `wsl.exe` parent was the installed app, started before the test) and was reused; the run does not establish the Quit fate of a keepalive spawned by the candidate app. |
| B4 | **MEDIUM / blocking (error UX)** | **A first-run terminal error hides the splash/error overlay.** On first launch with an external backend that rejects the profile session, and on an unrelated foreign port, the splash is shown during startup and then logged `window splash hidden (visible=no)` at terminal `ERROR`; no window is visible. Tray → Open shows the overlay correctly. | Final external run: `window splash hidden (visible=no)` at 03:57:19 on first-run `session-expired`; final foreign run: the same at 04:01:54 after `port-collision`; in both, window state showed the splash `visible:false`. Cause: on `ERROR`, `index.ts:421-424` calls `showSplash({activate: shouldActivateSplash(windows.isMainVisible())})`; when no main window is visible this is `false`, and `windows.ts:773-780` hides an already-existing splash instead of leaving it visible without activation. |

### Smallest safe direction (for the repair round; not implemented here)

- B2: normalize/milestone-compare `securityOrigin`/`embeddingOrigin`/`activeOrigin` as
  exact loopback origins (accept the trailing-slash form Chromium emits) and add a native
  (or shape-faithful) regression plus a handler-reached assertion. Keep all other denials.
- B1: choose a launcher-lifecycle design that actually outlives Electron on Windows while
  preserving stdout capture and no visible console; re-run the existing tests that currently
  assert no `detached`/visible console before changing them. This is a product design
  change, not a P3 documentation fix.
- B3: check keepalive liveness inside the distribution or track a Windows-side identity,
  instead of calling Windows `process.kill` with a Linux PID; keep the re-arm idempotent.
- B4: never hide an existing splash on `ERROR` merely because the main window was never
  shown; only avoid stealing focus when the app was hidden by the user.

## Gate results

All final checks use the candidate source/test tree at `5c9a61e`; the final commit adds
only docs/evidence and does not change code, tests or build inputs. Linux and Windows
`npm run verify` were re-run on that exact final HEAD; the native Electron runs use the
built bundle from `5c9a61e`. The Windows platform skips POSIX-only tests.

| Gate | Result | Evidence |
|---|---|---|
| Linux `npm run verify` (default locale) | **PASS** exit 0 | 42 test files passed; 614 tests passed, 0 failed, 0 skipped; typecheck/lint/build pass; docs check 15 files, 64 links, 0 problems |
| Linux `LC_ALL=C npm run verify` | **PASS** exit 0 | same: 42 files, 614 passed, 0 failed, 0 skipped; docs 15/64/0 |
| Native Windows `npm run verify` (Node 24.22.2 / npm 12.2.3, F:) | **PASS** exit 0 | 42 files: 38 passed, 4 skipped; 614 tests: 547 passed, 67 skipped (POSIX-only cases), 0 failed; typecheck/lint/build/docs pass; docs 15/64/0 |
| Windows `npm run dist` on F: (`--publish never`, unsigned) | **PASS** exit 0 | `release/win-unpacked`, `DSH-WSL-0.1.0-beta.19-x64-Portable.exe`, `DSH-WSL-0.1.0-beta.19-x64-Setup.exe`; asar 35 entries, no `dist/test/**` or `.map` |
| Linux `npm run smoke:headless` | **PASS** exit 0 | 6 checks (main start, unreachable wsl.exe, no fatal bootstrap, no unhandled rejection, no uncaught exception, shutdown path) |
| Linux `npm run chrome:smoke` | **PASS** exit 0 | 48 checks (tray, settings, update window, splash sign-in form, turn observer) |
| Linux `npm run composition:smoke` | **PASS** exit 0 | 31 checks (composed WebUI view, cookie reuse, layout, popover, teardown) |
| Native Electron/WSL2 owned backend | **PARTIAL / FAIL B1,B2** | 17 checks: 13 PASS (startup/tray/WebUI/cookie/navigation/close-to-tray/tray-open/restart/recovery/read-only update plan/profile isolation); second-instance product behavior PASS (driver status entry is a harness false negative — blank PowerShell `ExitCode`; detail shows the second process exited, primary window visible, `starts=1`); microphone deny/allow FAIL (B2); Quit survival FAIL (B1) |
| Native Electron/WSL2 external attach | **PARTIAL / FAIL B3,B4** | bounded session-expired error, token sign-in, attach to same PID 306566, secret rotation + re-auth, external PID unchanged and never signalled, and Quit leaving the external PID alive with `starts=1` PASS; first-run overlay hidden (B4); keepalive false liveness warnings every 10 s (B3) |
| Native Electron/WSL2 foreign listener | **PASS / FAIL B4** | non-DSH `python3 http.server` on fixed port: `port-collision`, no attach/spawn/signal, no `external-backend.json`, listener PID 308281 alive and HTTP 200 after refusal/Quit; first-run overlay hidden (B4) |
| Packaged runtime | **BLOCKED / NOT_RUN** | `--profile-probe` on the packaged binary still resolved `userData` under `%APPDATA%\wsl-web-shell` on C: even with `APPDATA` overridden to F:, so normal portable/installed launch was not attempted (would write C:). Portable `--profile-probe` only; installer install/uninstall runtime NOT_RUN. The native harness runs the same built main bundle + Electron + WSL2. |
| Dependencies (`npm audit --json --audit-level=high`, bounded 150 s, no `--fix`) | **FINDINGS, exit 1** | 27 vulnerabilities: 14 critical, 2 high, 11 moderate, 0 low/info; `prod: 1` (root package only; there are no runtime npm `dependencies`), 444 dev/optional/peer. All high/critical entries are in dev/build tooling (`electron-builder`, `eslint`, `vitest`/`vite`, `tar`/`node-gyp`, `cross-spawn`). No claim of zero CVE; no mass dependency upgrade performed. |
| Secret scan | **PASS** | Synthetic fixture tokens/cookies were absent from app and mock logs; committed diff contains no real tokens, cookies, user paths or raw logs. Secrets were used only in temp fixtures under `/tmp` and redacted from evidence. |

## Native acceptance detail (redacted)

Driver and mock are test-only files under gitignored `out/`; no product source was changed.
App log locations were under the workspace; the test profile used F:; WSL fixture dirs
were mode `700`, synthetic state `600`; no C: writes.

- Owned final: fresh isolated profile on F: (port 39301, mock `dsh` path), synthetic
  loopback mock with DSH-shaped cookie. Startup tray labels observed: `Focus window`,
  `Status: Connected`, `Restart WebUI`, `Settings…`, `Quit`; main window visible (width
  1281); WebUI marker `R3_MOCK_WEBUI_OK`; `document.cookie` empty (HttpOnly); footer
  READY. Cross-origin (`http://localhost:39301/frame`): notifications denied, microphone
  `NotAllowedError`, geolocation denied. Main origin: notifications denied, geolocation
  denied, camera `NotFoundError` (no device; not counted as a permission-denial proof).
  `window.open` null and top-level localhost navigation blocked (log
  `navigation blocked`). Close-to-tray hides; tray status `Connected (window hidden)`;
  tray Open restores focus. Second launch via PowerShell: `SECOND_PID=22992` exited and
  the primary window was visible with `starts=1` (the driver's status entry is a false
  negative because PowerShell printed a blank `ExitCode`; the detail satisfies the
  check). Tray Restart replaces PID 304646 with 304913 (starts 2). Killing the recorded
  mock yields recovery to PID 305166 (starts 3). Update window read-only: installed
  `0.2.1-rc.5`, target `0.4.0-rc.9`, manager/scope unknown, `commands: []`,
  `runAvailable:false`, Run/commands hidden; **Check again not pressed**. Microphone
  deny/allow both fail with no dialog (B2). Quit: app exits 0, mock PID 305166 is dead
  at 2 s and 7 s, port 39301 free, `starts` stays 3 (B1). Profile isolation and log
  redaction checks pass.
- External final: fresh profile on port 39302 with a synthetic external `dsh web`
  started outside the app (PID 306566, `starts=1`). Cold start waited up to 20 s, got
  rejected session, ended terminal `session-expired`; first-run overlay hidden (B4).
  Tray Open made the splash sign-in form (`#token-url`, `#authorize-submit`) available;
  submitting the pasted `dsh web:` line exchanged token (status 200), logged
  `external backend re-authorized with a pasted startup URL`, attached to PID 306566
  and reached READY with the same `starts=1`. After a synthetic secret rotation, health
  probes returned 401 twice, recovery returned to `session-expired` with the splash
  visible (main window visible), and a pasted new URL re-attached to the same PID 306566
  with `starts=1`. Keepalive liveness warnings repeated every 10 s (B3). Attached Quit
  left the external PID 306566 alive with `starts=1` and port 39302 listening; the app
  exited 0. The observed keepalive (`sleep 2147483647`, PID 602) was a pre-existing
  distribution keepalive owned by the already-running installed DSH WSL app (Windows
  `wsl.exe` parent was that installed app, started before this test) and was reused by
  the candidate; the run therefore does not establish the Quit fate of a keepalive
  spawned by the candidate itself. The live app and its keepalive were not modified.
- Foreign final: fresh profile on port 39303 with `python3 -m http.server` on
  `127.0.0.1:39303` (PID 308281) and a valid executable dummy `dsh` path. App ended
  `port-collision` ("service this app does not own") in about 1 s; no attach/spawn/
  signal; no `external-backend.json`; first-run overlay hidden (B4); listener PID 308281
  stayed alive and returned HTTP 200 after refusal and after Quit.
- Not run: real live DSH/Ubuntu installation or update (forbidden by scope); pause/stop
  and console Run paths (mock plan is copy-only with `runAvailable:false`; no real
  installation changed); installer install/uninstall runtime; packaged normal launch
  (blocked by C: profile resolution); real microphone capture; isolated Quit survival
  of a keepalive spawned by the candidate (a pre-existing distribution keepalive was
  reused). Live DSH compatibility is not proven by mock tests.

## Artifacts (F:, unsigned)

Built with `npm run dist` on the candidate source tree; artifacts are gitignored under
`out/r3-native/release` and not published. Hashes are for the locally built files; CI and
another build may differ.

| Artifact | Bytes | SHA-256 | Authenticode |
|---|---:|---|---|
| `DSH-WSL-0.1.0-beta.19-x64-Portable.exe` | 102411045 | `7e791bbb6076ea10f76dd36e5d941070ef91a71e4e8dffb6de06fef33416193b` | NotSigned |
| `DSH-WSL-0.1.0-beta.19-x64-Setup.exe` | 102576987 | `760c2428fc8db25d25cd1c87e3d46ff091d12968c90c5293b56fb3508516226a` | NotSigned |
| `win-unpacked/DSH WSL.exe` | 249832448 | `8166bd9e0b09b7fa74686ccb44172dc6d8527c9f17d69c13349ddf0efdebdd81` | NotSigned |
| `win-unpacked/resources/app.asar` | — | `42ce1c5e7709ae21b80e2411ff15c2b0117fbd4b029170833457e47d58315543` | n/a |

The two installer/portable hashes are build-instance-specific: two builds of the same
source tree (before and after a docs-only commit) produced different sizes/hashes for
`Portable`/`Setup` (the first build: 102411041/102576985 bytes, hashes
`83107951…`/`ab6eb7cd…`) while `app.asar` and `win-unpacked/DSH WSL.exe` were byte-identical.
The table records the build made for this candidate; docs/evidence-only commits do not
enter `dist`, `app.asar` or either installer payload.

`app.asar` has 35 entries (`/dist/**`, `/package.json`); no `dist/test/**` and no `.map`.
Unsigned artifacts are not signed by having a SHA-256; signing and stable vs next beta
remain owner decisions.

## Nine-finding matrix

| ID | Status on this candidate | Evidence |
|---|---|---|
| P1-1 | **PASS** (source/unit; native update pause/stop NOT_RUN) | R1 regression suite green; read-only update plan on native mock showed target/snapshot fields and hidden Run; no update executed |
| P1-2 | **PASS** (source/unit; no real install) | R1 regression suite green; native read-only plan refuses unknown manager/scope (`commands: []`, `runAvailable:false`); no global npm/pnpm invoked |
| P1-3 | **FAIL / BLOCKED** | Stop/proof unit suite green, foreign/external never signalled in native checks; **but Quit violates the accepted lifecycle contract**: the app-owned backend exits with Electron (B1). Native evidence overrides the unit-only claim. |
| P2-1 | **FAIL / BLOCKED** | Cross-origin iframe, notifications, geolocation and camera denials pass; camera is device-absent; trusted microphone path denied before dialog due origin-shape mismatch (B2). Native permission acceptance is not met. |
| P2-2 | **PASS** | R2 regression suite green; native startup/refresh/re-auth token exchanges returned 200 on exact loopback and loaded the WebUI; no token in app/mock logs |
| P2-3 | **PASS** | R2 regression suite green; isolated profile under F:, WSL fixture dirs `700`, state `600`, no foreign-root writes; userData/logs diagnostics as listed above |
| P2-4 | **PASS** | R2 regression suite green; bounded output/redaction tests; synthetic token/cookie absent from app and mock logs; diagnostics bounded |
| P3-1 | **PASS** | `tests/wsl-args.test.ts` fixture pins `LC_ALL=C` locally; Linux `npm run verify` passes under default locale and `LC_ALL=C` (614/614 each), no global locale change |
| P3-2 | **PASS (docs) / candidate blocked elsewhere** | README/README.ru/docs/spec/update/packaging label release status and candidate behavior; docs check 15 files/64 links/0 problems; README adds an explicit R3 BLOCKED status banner so intended behavior is not presented as verified. |

## Residual limitations and next action

- Candidate verdict recommendation: **BLOCKED**. Do not merge as stable-ready, tag or
  publish. Native acceptance found regressions in accepted R1/R2 behavior; source-level
  green tests are insufficient.
- Repair round (same PR, separate from P3 scope): fix B1 app-owned launcher lifetime,
  B2 origin normalization + native-shape test, B4 error-overlay visibility, and the
  non-blocking B3 keepalive liveness check; then re-run the full exact-HEAD matrix,
  including packaged runtime if possible. The current evidence and PR contain no
  fabricated pass.
- Not proven even after source gates: real DSH version compatibility, packaged
  portable/installer runtime (C: profile resolution), pause/stop/console update, real
  microphone capture, code signing, isolated Quit survival of a candidate-spawned
  keepalive (reused pre-existing keepalive in the final run).
