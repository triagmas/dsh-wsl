/**
 * Electron main entry point.
 *
 * Owns the single-instance lock, the supervisor lifetime, the tray, the
 * sandboxed backend window and the local splash/settings surfaces.
 */
import { app, dialog, ipcMain, Notification, shell, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { applyConfigPatch, requiresRestart } from './core/config.js';
import {
  CLEAN_SHUTDOWN_MARKER,
  describeChildProcessGone,
  describeError,
  describeWindowEvent,
  summarizePreviousSession,
} from './core/diagnostics.js';
import { createLatestVersionService } from './backend/github-versions.js';
import { describeInstallScope, type SharedDshReport } from './core/dsh-locate.js';
import { buildManualUpdatePlan } from './core/manual-update.js';
import { buildUpdateLogPath, buildUpdateScript, planRunsInConsole } from './core/update-console.js';
import { buildUpdateTargetSnapshot, updatedVersionFromReport } from './core/update-target.js';
import type { UpdateProbeData, UpdateTargetSnapshot } from './core/update-target.js';
import { UpdateSession } from './core/update-session.js';
import { runInConsole } from './wsl/console.js';
import { APP_DISPLAY_NAME, APP_ID, PROFILE_DIRECTORY } from './core/branding.js';
import { createLogger } from './core/logger.js';
import { isNewer } from './core/versions.js';
import { parsePopoverAnchor } from './core/footer.js';
import { probePort } from './core/port.js';
import { createFileExternalStore } from './core/external.js';
import { createFileRegistry } from './core/registry.js';
import { ShellError, Supervisor } from './core/supervisor.js';
import { buildOrigin } from './backend/urls.js';
import { createWslGateway } from './wsl/gateway.js';
import {
  decodeHelperRequest,
  HELPER_MODE_ENV,
  HELPER_REQUEST_ENV,
  HELPER_USER_DATA_ENV,
  runDetachedHelper,
} from './wsl/detached-helper.js';
import { decideReadyVisibility, decideTrayOpen, shouldActivateSplash } from './core/visibility.js';
import { createConfigStore } from './electron/config-store.js';
import { createWebClient } from './electron/web-client.js';
import { TrayController } from './electron/tray.js';
import { Windows } from './electron/windows.js';
import type {
  AppConfig,
  ConfigPatch,
  ShellStatus,
  UpdateProbe,
  VersionSnapshot,
} from '../shared/types.js';

/**
 * Identity and profile (issue #14).
 *
 * The product is now called "DSH WSL", but the profile directory keeps its
 * established name: it holds `config.json`, logs, the owned-server registry and
 * the versions cache. Changing it would silently orphan the user's settings and
 * port choice, so the path is pinned here, before anything reads `userData`.
 */
if (process.env[HELPER_MODE_ENV] === '1') {
  // Detached helper mode: a GUI Electron process that owns one hidden wsl.exe
  // child across Tray Quit. It must not acquire the single-instance lock, show
  // any window or fall through to a different profile before the request is
  // decoded.
  const helperUserData = process.env[HELPER_USER_DATA_ENV];
  if (helperUserData !== undefined && helperUserData !== '') {
    app.setPath('userData', helperUserData);
  }
  const request = decodeHelperRequest(process.env[HELPER_REQUEST_ENV]);
  if (request === null) {
    process.stderr.write('wsl-web-shell: invalid detached helper request\n');
    process.exit(127);
  } else {
    runDetachedHelper(request);
  }
} else {
  app.setName(APP_DISPLAY_NAME);
  app.setPath('userData', join(app.getPath('appData'), PROFILE_DIRECTORY));

  /**
   * Profile self-test (issue #14).
   *
   * Proves on a packaged build — portable and installed — that the rename did not
   * move the profile: the recorded `userData` must still point at
   * `%APPDATA%\wsl-web-shell`, where the user's config and logs live.
   *
   *   DSH WSL.exe --profile-probe=<file.json>
   */
  const PROFILE_PROBE_PREFIX = '--profile-probe=';
  const profileProbeArg = process.argv.find((argument) => argument.startsWith(PROFILE_PROBE_PREFIX));

  if (profileProbeArg !== undefined) {
    const target = profileProbeArg.slice(PROFILE_PROBE_PREFIX.length);
    try {
      writeFileSync(
        target,
        `${JSON.stringify(
          {
            name: app.getName(),
            version: app.getVersion(),
            packaged: app.isPackaged,
            execPath: process.execPath,
            appData: app.getPath('appData'),
            userData: app.getPath('userData'),
            configPath: join(app.getPath('userData'), 'config.json'),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      app.exit(0);
    } catch {
      app.exit(1);
    }
  } else if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    void bootstrap().catch((error: unknown) => {
      // A failure before the logger exists must still be visible and fatal.
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      process.stderr.write(`wsl-web-shell: fatal startup error: ${message}\n`);
      app.exit(1);
    });
  }
}

async function bootstrap(): Promise<void> {
  app.setAppUserModelId(APP_ID);

  const userData = app.getPath('userData');
  const logPath = join(userData, 'logs', 'app.log');
  const log = createLogger(logPath);
  // Read the tail before this run writes anything: it is the previous run's
  // last words. A missing shutdown marker means it did not exit through the
  // app's own quit path (external kill, power loss, native fault).
  const previousSession = summarizePreviousSession(log.tail(10).split('\n'));
  log.info(`wsl-web-shell ${app.getVersion()} starting (pid=${process.pid})`);
  if (previousSession.lastEvent !== '') {
    log.info(
      previousSession.clean
        ? `previous session: clean shutdown (last event: ${previousSession.lastEvent})`
        : `previous session: ended without a clean shutdown (last event: ${previousSession.lastEvent})`,
    );
  }

  /**
   * Fatal main-process faults used to end the app silently. The outcome stays
   * fatal on purpose; only the cause is now recorded (message only — never a
   * stack, a token or a user path).
   */
  const reportFatal = (kind: string, error: unknown): void => {
    log.error(`${kind}: ${describeError(error)}`);
    process.exit(1);
  };
  process.on('uncaughtException', (error: unknown) => reportFatal('uncaught exception', error));
  process.on('unhandledRejection', (reason: unknown) => reportFatal('unhandled rejection', reason));
  app.on('child-process-gone', (_event, details) => {
    log.error(describeChildProcessGone(details));
  });
  app.on('quit', (_event, exitCode) => {
    log.info(`app quit (exit code=${exitCode})`);
  });

  // Windows announces logoff/shutdown on the window before closing it: without
  // this flag an OS-initiated close would look like the user clicking X.
  let sessionEnding = false;

  const versions = createLatestVersionService({
    cachePath: join(userData, 'versions-cache.json'),
    log,
  });
  const configStore = createConfigStore(join(userData, 'config.json'));
  let config: AppConfig = configStore.load();
  const registry = createFileRegistry(join(userData, 'owned-server.json'));
  const external = createFileExternalStore(join(userData, 'external-backend.json'));
  const rendererDir = join(__dirname, '..');
  const preloadDir = join(__dirname, '..', 'preload');

  // Origin of the running backend; updated from every status snapshot so the
  // navigation guard always matches the page that is actually loaded.
  let activePort = config.port;
  // Whether the user was ever shown a window in this session; afterwards the
  // visibility choice belongs to the user, not to the startup setting.
  let everShown = false;
  let loadedGeneration: number | null = null;

  const windows: Windows = new Windows({
    rendererDir,
    preloadDir,
    log,
    origin: () => buildOrigin(activePort),
    devToolsEnabled: !app.isPackaged || process.env.WSL_WEB_SHELL_DEVTOOLS === '1',
    onRendererGone: () => {
      log.warn('renderer process gone; health supervisor will decide on recovery');
    },
    onExternalLink: (url: string) => {
      windows.openExternal(url);
    },
    onTurnFinished: () => {
      // The WebUI has no notification of its own; the shell announces a finished
      // turn from the main process while its window is out of sight.
      if (!Notification.isSupported()) {
        log.warn('turn finished but this system does not support notifications');
        return;
      }
      try {
        const notification = new Notification({
          title: APP_DISPLAY_NAME,
          body: 'The assistant has finished its turn.',
        });
        notification.on('click', () => {
          windows.showMain();
        });
        notification.show();
        log.info('turn finished notification shown');
      } catch (error) {
        log.warn(`turn finished notification failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    },
    onSessionEnd: () => {
      log.info('system session end: quitting gracefully');
      quit();
    },
    onVisibilityChanged: (visible: boolean) => {
      if (visible) everShown = true;
      supervisor.markHidden(!visible);
      // The splash is an overlay of this window: it leaves with it.
      if (!visible) windows.hideSplash();
      tray?.update(supervisor.getStatus(), visible);
    },
    onWindowEvent: (context) => {
      if (context.event === 'session-end') {
        sessionEnding = true;
        log.info('system session end announced');
        return;
      }
      log.info(describeWindowEvent({ ...context, quitting, sessionEnding }));
    },
  });

  // Electron sessions only exist after `app.whenReady()`, so the session is
  // resolved lazily and configured in `whenReady` below.
  const web = createWebClient(() => windows.configureSession(), log);
  const wsl = createWslGateway({
    log,
    detachedLauncher: {
      execPath: process.execPath,
      argsPrefix: app.isPackaged ? [] : [app.getAppPath()],
      userData,
    },
  });

  /** Footer payload; installed comes from the running status, upstream from cache. */
  function versionSnapshot(): VersionSnapshot {
    const cache = versions.snapshot();
    const installed = supervisor.getStatus().dshVersion;
    return {
      installed,
      latest: cache.latest,
      checkedAt: cache.checkedAt,
      error: cache.error,
      updateAvailable: cache.latest !== null && isNewer(cache.latest.version, installed),
    };
  }

  let tray: TrayController | null = null;
  let healthTimer: NodeJS.Timeout | null = null;
  let quitting = false;

  /**
   * Read-only inspection of the installation the launcher uses.
   *
   * Runs only when the update window opens or asks to check again, never on the
   * launch path. It is deliberately not cached: after the owner runs the manual
   * command, a cached report would keep claiming the old version until the app
   * restarts.
   *
   * `overrides` pins the exact distribution, executable and Node runtime for the
   * post-update check: a `dsh` found elsewhere on PATH must not be mistaken for
   * the one this run replaced.
   */
  async function inspectInstallation(
    overrides: { distro?: string; dshPath?: string | null; nodePath?: string | null } = {},
  ): Promise<SharedDshReport | null> {
    const runtime = supervisor.resolvedRuntime();
    const status = supervisor.getStatus();
    const dshPath = overrides.dshPath !== undefined ? overrides.dshPath : runtime?.dshPath ?? status.dshPath;
    if (dshPath === null) return null;
    try {
      return await wsl.inspectSharedDsh({
        distro: overrides.distro ?? config.distro,
        appRoot: config.runtimeRoot,
        dshPath,
        nodePath: overrides.nodePath !== undefined ? overrides.nodePath : runtime?.nodePath ?? null,
        ownPid: supervisor.ownedPid(),
      });
    } catch (error) {
      log.warn(`update: inspecting the installation failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Capture the complete immutable target the update window presents.
   *
   * Everything the console run depends on is frozen here: the installation and
   * its package-manager provenance, the published target, the install command
   * list, the backend process identity and the launch parameters. The probe
   * carries the SHA-256 of this snapshot as its confirmation id.
   */
  async function captureUpdateTarget(
    force = false,
  ): Promise<{ snapshot: UpdateTargetSnapshot; probe: UpdateProbeData }> {
    // "Check again" is an explicit request, so it must not wait out the 18-hour
    // cache: the owner pressed it because they expect a version published since
    // the last lookup to appear.
    await (force ? versions.refresh() : versions.refreshIfStale()).catch(() => undefined);
    const status = supervisor.getStatus();
    const runtime = supervisor.resolvedRuntime();
    const report = await inspectInstallation();
    const installation = report?.installation ?? null;
    const target = versions.snapshot().latest?.version ?? null;

    const statusKind: 'owned' | 'attached' | 'none' = status.ownedServer
      ? 'owned'
      : status.externalBackend
        ? 'attached'
        : 'none';
    // Discover and revalidate the unit before freezing the identity: a probe
    // failure leaves the unit unknown, which makes the plan copy-only.
    if (statusKind === 'attached') await supervisor.discoverAttachedUnit();
    const identity = supervisor.backendIdentity();
    const kind = identity.kind;
    const unit = identity.unit;
    const plan = buildManualUpdatePlan({
      installation,
      target,
      targetError: versions.snapshot().error,
      backend: kind,
      unit,
    });
    const snapshot = buildUpdateTargetSnapshot({
      distro: config.distro,
      config,
      installation,
      target,
      plan,
      backend: { ...identity },
      nodePath: runtime?.nodePath ?? null,
    });
    const probe: UpdateProbeData = {
      installed: plan.installed,
      target,
      distro: config.distro,
      dshPath: installation?.path ?? runtime?.dshPath ?? status.dshPath,
      installManager: installation?.manager ?? 'unknown',
      installScope: installation === null ? 'unknown' : describeInstallScope(installation.prefix),
      commands: [...plan.commands],
      description: plan.description,
      state: plan.state,
      runAvailable: planRunsInConsole(plan),
    };
    return { snapshot, probe };
  }

  const supervisor: Supervisor = new Supervisor({
    config: () => config,
    wsl,
    web,
    registry,
    external,
    // A cold start gives a backend the owner runs outside this app a short head
    // start before the app takes the port for its own backend.
    discoveryGraceMs: 5_000,
    discoveryPollMs: 500,
    log,
    probePort,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    appVersion: app.getVersion(),
    logPath: () => logPath,
    publish: (status) => {
      activePort = status.port;
      windows.publishStatus(status);
      windows.publishVersions(versionSnapshot());
      tray?.update(status, windows.isMainVisible());
      onStatusChange(status);
    },
  });

  const updateSession = new UpdateSession({
    capture: captureUpdateTarget,
    prepareRun: (snapshot) => {
      const logPath = buildUpdateLogPath(new Date().toISOString().replace(/[:.]/g, '-'));
      if (logPath === null) return null;
      const script = buildUpdateScript(snapshot.commands, logPath, {
        // `wsl.exe --exec` starts no login shell, so the Node.js that runs npm
        // has to be put on PATH explicitly.
        nodePath: snapshot.launch.nodePath,
      });
      return script === null ? null : { script, logPath };
    },
    suspend: (snapshot) => supervisor.suspendForUpdate(snapshot.backend),
    resume: () => supervisor.resumeAfterUpdate(),
    runConsole: (snapshot, script) => runInConsole({ distro: snapshot.distro, script }),
    inspectAfter: async (snapshot) => {
      const report = await inspectInstallation({
        distro: snapshot.distro,
        dshPath: snapshot.dshPath,
        nodePath: snapshot.launch.nodePath,
      });
      return report === null ? null : updatedVersionFromReport(snapshot, report);
    },
    // Only the supervisor knows whether the backend is actually back.
    backendState: () => supervisor.getStatus().state,
    log: (message) => log.info(message),
  });

  async function updateProbe(force = false): Promise<UpdateProbe> {
    return await updateSession.probe(force);
  }

  const onStatusChange = (status: ShellStatus): void => {
    switch (status.state) {
      case 'READY': {
        windows.closeSplash();
        // A new backend generation means the page behind the same URL is stale.
        const generation = supervisor.readyGeneration;
        const force = loadedGeneration !== null && loadedGeneration !== generation;
        loadedGeneration = generation;
        void windows
          .loadBackend(buildOrigin(status.port), { force })
          .catch((error: unknown) => {
            log.error(`loading WebUI failed: ${error instanceof Error ? error.name : 'error'}`);
          });
        const decision = decideReadyVisibility({
          openOnLaunch: config.openOnLaunch,
          everShown,
          visible: windows.isMainVisible(),
        });
        if (decision === 'show') windows.showMain();
        void versions
          .refreshIfStale()
          .then(() => windows.publishVersions(versionSnapshot()))
          .catch(() => undefined);
        break;
      }
      case 'RECOVERING':
      case 'ERROR':
        // First launch and an open window show the terminal error; an app the
        // user explicitly hid in the tray never steals focus with the overlay.
        windows.showSplash({
          activate: shouldActivateSplash({ mainVisible: windows.isMainVisible(), everShown }),
        });
        break;
      case 'HIDDEN_IN_TRAY':
        windows.closeSplash();
        break;
      case 'QUITTING':
        windows.closeSplash();
        break;
      default:
        break;
    }
    scheduleHealthChecks();
  };

  const scheduleHealthChecks = (): void => {
    if (healthTimer !== null) clearTimeout(healthTimer);
    healthTimer = null;
    if (quitting) return;
    const status = supervisor.getStatus();
    if (status.state !== 'READY' && status.state !== 'HIDDEN_IN_TRAY') return;
    const interval = status.state === 'READY' ? 10_000 : 25_000;
    healthTimer = setTimeout(() => {
      void supervisor.healthTick().finally(() => scheduleHealthChecks());
    }, interval);
    healthTimer.unref?.();
  };

  const quit = (): void => {
    quitting = true;
    log.info('quit requested');
    if (healthTimer !== null) clearTimeout(healthTimer);
    healthTimer = null;
    windows.setQuitting();
    tray?.destroy();
    tray = null;
    const detached = supervisor.detach().catch((error: unknown) => {
      log.error(`detaching the backend failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
    void detached.finally(() => {
      // Marker read by the next start to separate a clean exit from a kill.
      log.info(CLEAN_SHUTDOWN_MARKER);
      windows.destroyAll();
      app.quit();
    });
  };

  const startTray = (): void => {
    if (tray !== null) return;
    tray = new TrayController({
      iconPath: join(rendererDir, 'assets', 'tray.png'),
      log: (message) => log.info(message),
      handlers: {
        open: () => {
          const state = supervisor.getStatus().state;
          if (decideTrayOpen(state) === 'overlay') {
            // Nothing loadable yet: bring the actionable overlay to the front.
            windows.showSplash({ activate: true });
            return;
          }
          windows.showMain();
          if (state === 'READY' || state === 'HIDDEN_IN_TRAY') {
            void supervisor.healthTick().catch(() => undefined);
          }
        },
        status: () => {
          const status = supervisor.getStatus();
          const lines = [
            `State: ${status.state}`,
            `Message: ${status.message}`,
            status.detail === null ? null : `Detail: ${status.detail}`,
            `Distribution: ${status.distro}`,
            `Port: ${status.port}`,
            `Backend managed by this app: ${status.ownedServer ? 'yes' : 'no'}`,
            `Log: ${logPath}`,
          ].filter((line): line is string => line !== null);
          void dialog.showMessageBox({
            type: status.state === 'ERROR' ? 'error' : 'info',
            title: 'DSH WSL — Connection status',
            message: status.message,
            detail: lines.join('\n'),
            buttons: ['OK'],
          });
        },
        restart: () => {
          const state = supervisor.getStatus().state;
          void updateSession
            .withSupervisorOp(async () => {
              if (state === 'ERROR') await supervisor.retry();
              else await supervisor.restart();
            })
            .catch(() => undefined);
        },
        settings: () => windows.openSettings(),
        quit,
      },
    });
    tray.create();
    tray.update(supervisor.getStatus(), false);
  };

  const isTrustedSender = (event: IpcMainInvokeEvent): boolean => {
    const url = event.senderFrame?.url ?? '';
    return url.startsWith('file://');
  };

  const guard = <T>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<T> | T,
  ): void => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (!isTrustedSender(event)) {
        log.warn(`rejected ${channel} from untrusted sender`);
        throw new Error('untrusted-sender');
      }
      return await handler(event, ...args);
    });
  };

  guard('shell:status:get', () => supervisor.getStatus());

  // --- footer bar and settings popover -----------------------------------
  guard('footer:status', () => supervisor.getStatus());
  guard('footer:versions', () => versionSnapshot());
  guard('footer:toggle-settings', (_event, anchor) => {
    const parsed = parsePopoverAnchor(anchor);
    if (parsed === null) throw new Error('invalid-anchor');
    windows.toggleSettingsPopover(parsed);
  });
  guard('footer:open-release', () => {
    // Only the URL that came from the upstream lookup may be opened, and only
    // through the system browser (never inside the WebUI).
    const url = versions.snapshot().latest?.url ?? null;
    if (url !== null) windows.openExternal(url);
  });
  guard('popover:close', () => {
    windows.closeSettingsPopover();
  });

  // --- manual update window (issue #12 follow-up) -----------------------
  guard('footer:open-update', () => {
    windows.closeSettingsPopover();
    windows.openUpdateConfirm();
  });
  // Both channels inspect again: the window must never show a stale verdict
  // after the owner ran a command in a WSL terminal.
  guard('update:probe', async () => await updateProbe());
  guard('update:recheck', async () => await updateProbe(true));
  // The one channel that runs anything: the same commands the window shows, in
  // a visible console, and nothing else.
  guard('update:run', async (_event, request: unknown) => await updateSession.run(request));
  guard('update:close', () => {
    windows.closeUpdateConfirm();
  });

  guard('settings:open-window', () => {
    windows.openSettings();
  });

  guard('shell:retry', async () => {
    await updateSession.withSupervisorOp(() => supervisor.retry().catch(() => undefined));
  });

  guard('shell:authorize-external', async (_event, tokenUrl: unknown) => {
    if (typeof tokenUrl !== 'string' || tokenUrl.length > 2048) throw new Error('invalid-token-url');
    await updateSession.withSupervisorOp(() => supervisor.authorizeExternal(tokenUrl));
  });

  guard('shell:open-logs', async () => {
    await shell.openPath(join(userData, 'logs'));
  });

  guard('shell:quit', () => {
    quit();
  });

  guard('settings:load', async () => ({
    config,
    distros: await wsl.listDistros().catch((error: unknown) => {
      log.warn(`listing distributions failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return [] as string[];
    }),
    status: supervisor.getStatus(),
    configPath: configStore.path(),
  }));

  guard('settings:distros', async () => wsl.listDistros().catch(() => [] as string[]));

  guard('settings:open-config', async () => {
    await shell.openPath(userData);
  });

  guard('settings:close', () => {
    windows.closeSettingsWindow();
  });

  ipcMain.handle('settings:save', async (event, patch: unknown) => {
    if (!isTrustedSender(event)) throw new Error('untrusted-sender');
    return await saveConfig(patch);
  });

  async function saveConfig(rawPatch: unknown): Promise<{
    ok: boolean;
    errors: string[];
    restartRequired: boolean;
    config: AppConfig;
  }> {
    return await updateSession.withSettings(() => applySettingsPatch(rawPatch));
  }

  async function applySettingsPatch(rawPatch: unknown): Promise<{
    ok: boolean;
    errors: string[];
    restartRequired: boolean;
    config: AppConfig;
  }> {
    if (rawPatch === null || typeof rawPatch !== 'object') {
      return { ok: false, errors: ['invalid settings payload'], restartRequired: false, config };
    }
    const patch = rawPatch as ConfigPatch;
    if (typeof patch.port !== 'undefined') {
      const port = Number(patch.port);
      if (Number.isInteger(port) && port > 0) {
        const taken = await probePort(port).catch(() => 'occupied' as const);
        if (taken === 'occupied' && port !== config.port) {
          return {
            ok: false,
            errors: [`port ${port} is already in use; stop the other service or choose a free port`],
            restartRequired: false,
            config,
          };
        }
      }
    }
    const result = applyConfigPatch(config, patch);
    if (result.errors.length > 0) {
      return { ok: false, errors: result.errors, restartRequired: false, config };
    }
    const restartRequired = requiresRestart(config, result.config);
    config = result.config;
    configStore.save(config);
    log.info('settings saved');
    if (restartRequired) log.info('backend restart required to apply new settings');
    return { ok: true, errors: [], restartRequired, config };
  }

  app.on('second-instance', () => {
    windows.showMain();
  });

  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quit();
  });

  app.on('window-all-closed', () => {
    // Tray application: closing every window must keep the supervisor alive.
  });

  app.on('activate', () => windows.showMain());

  app.whenReady().then(async () => {
    // Sessions and the tray only become available once Electron is ready.
    windows.configureSession();
    startTray();
    windows.showSplash({ activate: true });
    tray?.update(supervisor.getStatus(), false);
    // Informational only: the footer must never delay or block the backend.
    void versions
      .refreshIfStale()
      .then(() => windows.publishVersions(versionSnapshot()))
      .catch(() => undefined);
    try {
      await supervisor.start();
    } catch (error) {
      log.error(
        `startup failed: ${error instanceof ShellError ? `${error.code}: ${error.message}` : String(error)}`,
      );
    }
  });
}
