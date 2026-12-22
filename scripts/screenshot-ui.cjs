/*
 * Headless check of the app-owned chrome (issue #9), and the source of the
 * screenshots in docs/media.
 *
 * It loads the shipped footer and popover pages with their shipped preloads and
 * answers the IPC channels with fixed test data — no WSL, no DeepSeek Harness, no
 * owner desktop. After loading, it asserts what the pages actually rendered and
 * exercises the popover's save path, so a broken footer fails in CI instead of
 * only looking wrong in a picture.
 *
 *   npm run chrome:smoke      render + assert (used by CI)
 *   npm run screenshots       render + assert + write docs/media/*.png
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

// Software rendering only: capturePage under Xvfb fails with a viz error when a
// GPU process is involved.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');

const root = join(__dirname, '..');
const dist = join(root, 'dist');
const outDir = join(root, 'docs', 'media');
const scratch = mkdtempSync(join(tmpdir(), 'wsl-web-shell-shots-'));
const WIDTH = 1100;
const HEIGHT = 700;
const FOOTER_HEIGHT = 32;
const POPOVER = { width: 360, height: 460 };
const writeImages = process.argv.includes('--write-images');

const status = {
  state: 'READY',
  detail: null,
  distro: 'Ubuntu',
  port: 3080,
  pid: 48211,
  origin: 'http://127.0.0.1:3080/',
  dshVersion: '0.2.1-rc.5',
  updatedAt: '2026-11-06T13:41:00.000Z',
};

const versions = {
  installed: '0.2.1-rc.5',
  latest: {
    version: '0.2.2-rc.1',
    url: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.1',
    prerelease: true,
    publishedAt: '2026-11-04T09:12:00.000Z',
  },
  checkedAt: '2026-11-06T13:41:02.000Z',
  error: null,
  updateAvailable: true,
};

const config = {
  distro: 'Ubuntu',
  port: 3080,
  workspace: '/home/tester/projects/harness',
  dshPath: null,
  isolateEnvironment: true,
  runtimeRoot: '~/.local/share/wsl-web-shell',
  openOnLaunch: true,
  autoRestart: true,
  maxRestartAttempts: 3,
};

/** The update fixture is what the manual update window shows (issues #12, #17). */
const updateProbe = {
  installed: '0.2.1-rc.5',
  target: '0.2.2-rc.1',
  distro: 'Ubuntu',
  dshPath: '/home/tester/.npm-global/bin/dsh',
  installManager: 'npm',
  installScope: 'user (/home/tester/.npm-global)',
  commands: [
    'sudo systemctl stop dsh-web.service',
    'npm install -g @deepseek-ai/dsh@0.2.2-rc.1',
    'sudo systemctl start dsh-web.service',
  ],
  description: null,
  state: 'pending',
};

/**
 * What the splash shows while an attached backend rejects this profile's session
 * (issue #58). The form must accept the whole `dsh web:` line, not only a bare URL.
 */
const splashAuthStatus = {
  state: 'ERROR',
  message: 'The running DeepSeek Harness no longer accepts this app profile\'s session.',
  detail: 'The backend is still running; its session for this profile expired. Sign in again with the URL below, or stop it and let this app start its own.',
  ownedServer: false,
  externalBackend: false,
  canRetry: true,
  authRequired: true,
  port: 3080,
  distro: 'Ubuntu',
  attempt: 0,
  maxAttempts: 4,
  logPath: '/tmp/app.log',
  dshVersion: '0.2.2-rc.3',
  dshPath: '/home/tester/.local/bin/dsh',
  updatedAt: '2026-12-13T11:00:50.000Z',
};
/** URLs the splash handed to `shell:authorize-external`. */
const authorizations = [];
/** Turn states the backend observer preload sent. */
const turnStates = [];

/** Patches received through `settings:save`, asserted below. */
const saves = [];
let releaseOpened = 0;
let popoverCloseCalls = 0;
let updateOpened = 0;
let updateRechecks = 0;
let updateCloseCalls = 0;

function registerIpc() {
  ipcMain.handle('footer:status', () => status);
  ipcMain.handle('footer:versions', () => versions);
  ipcMain.handle('footer:toggle-settings', () => undefined);
  ipcMain.handle('footer:open-release', () => {
    releaseOpened += 1;
  });
  ipcMain.handle('footer:open-update', () => {
    updateOpened += 1;
  });
  ipcMain.handle('update:probe', () => updateProbe);
  ipcMain.handle('update:recheck', () => {
    updateRechecks += 1;
    return updateProbe;
  });
  ipcMain.handle('update:close', () => {
    updateCloseCalls += 1;
  });
  ipcMain.handle('popover:close', () => {
    popoverCloseCalls += 1;
  });
  ipcMain.handle('settings:open-window', () => undefined);
  ipcMain.handle('settings:distros', () => ['Ubuntu', 'Ubuntu-24.04', 'Debian']);
  ipcMain.on('webui:turn-state', (_event, payload) => {
    turnStates.push(payload);
  });
  ipcMain.handle('shell:status:get', () => splashAuthStatus);
  ipcMain.handle('shell:retry', () => undefined);
  ipcMain.handle('shell:open-logs', () => undefined);
  ipcMain.handle('shell:quit', () => undefined);
  ipcMain.handle('shell:authorize-external', (_event, tokenUrl) => {
    authorizations.push(tokenUrl);
    return undefined;
  });
  ipcMain.handle('settings:load', () => ({
    config,
    distros: ['Ubuntu', 'Ubuntu-24.04', 'Debian'],
    status,
    restartRequired: false,
  }));
  ipcMain.handle('settings:save', (_event, patch) => {
    // Mirrors the real handler: the normalised value comes back to the page.
    saves.push(patch);
    if (typeof patch?.workspace === 'string' && patch.workspace.endsWith('/')) {
      config.workspace = patch.workspace.replace(/\/+$/, '');
    }
    return { ok: true, errors: [], restartRequired: false, config };
  });
}

async function windowFor(width, height, preload, file) {
  const window = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: true,
    frame: false,
    backgroundColor: '#0b0f16',
    webPreferences: {
      preload: join(dist, 'preload', preload),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  await window.loadURL(file.startsWith('file:') ? file : pathToFileURL(file).href);
  window.showInactive();
  return window;
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate(window, script) {
  return window.webContents.executeJavaScript(script, true);
}

/** Let the preload's invoke() round-trip resolve and the DOM update. */
async function waitForText(window, selector, expected) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const text = await evaluate(window, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
    if (text.includes(expected)) return text;
    await settle(50);
  }
  return evaluate(window, `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
}

async function capture(window, name) {
  await settle(250);
  const image = await window.webContents.capturePage();
  const file = join(scratch, name);
  writeFileSync(file, image.toPNG());
  return pathToFileURL(file).href;
}

function compose(file, body) {
  const html = `<!doctype html><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:#0b0f16;overflow:hidden}
    img{display:block}
    .stage{position:relative;width:${WIDTH}px;height:${HEIGHT}px}
    .pop{position:absolute;right:16px;bottom:${FOOTER_HEIGHT + 6}px;width:${POPOVER.width}px;
      border-radius:8px;box-shadow:0 16px 40px rgba(0,0,0,.6)}
  </style><div class="stage">${body}</div>`;
  writeFileSync(file, html);
  return pathToFileURL(file).href;
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

async function checkFooter() {
  const bar = await windowFor(WIDTH, FOOTER_HEIGHT, 'chrome.js', join(dist, 'chrome', 'index.html'));
  const stateLabel = await waitForText(bar, '#conn-label', 'Connected');
  check('footer renders the connection state', stateLabel.trim() === 'Connected', stateLabel);

  const endpoint = await evaluate(bar, "document.querySelector('#endpoint')?.textContent ?? ''");
  check('footer shows distro and port', endpoint === 'WSL Ubuntu :3080', endpoint);

  const tone = await evaluate(bar, "document.querySelector('#dot')?.dataset.tone ?? ''");
  check('healthy state is green', tone === 'ok', tone);

  const installed = await waitForText(bar, '#installed', '0.2.1-rc.5');
  check('footer shows the running DSH version', installed.includes('0.2.1-rc.5'), installed);

  const latest = await waitForText(bar, '#latest', '0.2.2-rc.1');
  check('footer shows the latest GitHub release', latest.includes('GitHub 0.2.2-rc.1'), latest);

  const arrow = await evaluate(bar, "!document.querySelector('#latest-arrow')?.hidden");
  check('a newer release is signalled without relying on colour', arrow === true);

  await evaluate(bar, "document.querySelector('#latest').click(), null");
  await settle(120);
  check('the release link is handed to the main process', releaseOpened === 1, String(releaseOpened));

  const pill = await evaluate(bar, "document.querySelector('#update')?.hidden ?? true");
  check('the update offer is visible while an update exists', pill === false, String(pill));
  const pillVersion = await waitForText(bar, '#update-version', '0.2.2-rc.1');
  check('the update offer names the new version', pillVersion.trim() === '0.2.2-rc.1', pillVersion);
  const icon = await evaluate(bar, "document.querySelector('#update .update-icon path')?.getAttribute('stroke') ?? ''");
  check('the update offer carries the circular arrow', icon === 'currentColor', icon);

  await evaluate(bar, "document.querySelector('#update').click(), null");
  await settle(120);
  check('the update offer asks the main process for the confirmation window', updateOpened === 1, String(updateOpened));

  await evaluate(bar, "document.querySelector('#gear').click(), null");
  await settle(120);
  const expanded = await evaluate(bar, "document.querySelector('#gear').getAttribute('aria-expanded')");
  check('the gear announces the settings popover state', expanded === 'true', expanded);

  const height = await evaluate(bar, "document.querySelector('#bar').getBoundingClientRect().height");
  check('the bar is 30-34 px tall', height >= 30 && height <= 34, String(height));

  return bar;
}

async function checkPopover() {
  const popover = await windowFor(POPOVER.width, POPOVER.height, 'popover.js', join(dist, 'popover', 'index.html'));
  const groups = await evaluate(popover, "document.querySelectorAll('details.group').length");
  check('settings are grouped and collapsible', groups === 3, String(groups));

  const distroOptions = await evaluate(popover, "document.querySelectorAll('#distro option').length");
  check('the distro list is populated', distroOptions >= 3, String(distroOptions));

  const values = await evaluate(
    popover,
    `(() => {
      const v = (id) => document.getElementById(id);
      return { port: v('port').value, workspace: v('workspace').value, isolate: v('isolateEnvironment').checked };
    })()`,
  );
  check('the popover is pre-filled from the stored config', values.port === '3080', JSON.stringify(values));
  check('the workspace field shows the stored value', values.workspace === '/home/tester/projects/harness', values.workspace);
  check('the isolation toggle reflects the stored config', values.isolate === true);

  // Trailing slash: accepted by Settings, normalised before it reaches the config.
  await evaluate(
    popover,
    `(() => {
      const field = document.getElementById('workspace');
      field.value = '/home/tester/projects/harness/';
      document.getElementById('form').requestSubmit();
      return null;
    })()`,
  );
  await settle(200);
  const saved = saves.at(-1);
  check('save goes through the existing settings channel', saves.length === 1, String(saves.length));
  check('the typed value is sent unchanged for main-process validation', saved?.workspace === '/home/tester/projects/harness/');
  const notice = await evaluate(popover, "document.querySelector('#notice')?.textContent ?? ''");
  check('a successful save is reported', notice.toLowerCase().includes('saved'), notice);
  const normalised = await evaluate(popover, "document.getElementById('workspace').value");
  check('the canonical value is re-rendered after save', normalised === '/home/tester/projects/harness', normalised);

  await evaluate(popover, "document.getElementById('close').click(), null");
  await settle(120);
  check('the popover closes itself on request', popoverCloseCalls === 1, String(popoverCloseCalls));

  return popover;
}

async function checkUpdateWindows() {
  const confirm = await windowFor(640, 620, 'update.js', join(dist, 'update', 'confirm.html'));
  const installed = await waitForText(confirm, '#installed', '0.2.1-rc.5');
  check('the update window states the installed version', installed.trim() === '0.2.1-rc.5', installed);
  const target = await waitForText(confirm, '#target', '0.2.2-rc.1');
  check('the update window states the exact available version', target.trim() === '0.2.2-rc.1', target);
  const binary = await evaluate(confirm, "document.getElementById('binary')?.textContent ?? ''");
  check('the update window names the executable', binary === '/home/tester/.npm-global/bin/dsh', binary);
  const scope = await evaluate(confirm, "document.getElementById('scope')?.textContent ?? ''");
  check('the update window names the install scope', scope.toLowerCase().includes('npm, global user'), scope);

  const commands = await evaluate(
    confirm,
    "Array.from(document.querySelectorAll('#command-list code')).map((node) => node.textContent)",
  );
  check('the update window shows the stop/install/start commands', commands.length === 3, JSON.stringify(commands));
  check('the first command stops the system unit', commands[0] === 'sudo systemctl stop dsh-web.service', commands[0]);
  check('the install command names the exact version', commands[1] === 'npm install -g @deepseek-ai/dsh@0.2.2-rc.1', commands[1]);
  check('the last command starts the unit again', commands[2] === 'sudo systemctl start dsh-web.service', commands[2]);
  const copyButtons = await evaluate(confirm, "document.querySelectorAll('#command-list button').length");
  check('every command has its own copy button', copyButtons === 3, String(copyButtons));
  const copyAll = await evaluate(confirm, "document.getElementById('copy-all')?.hidden ?? true");
  check('the window offers Copy all', copyAll === false, String(copyAll));
  const password = await evaluate(confirm, "document.querySelectorAll('input[type=password]').length");
  check('the window never asks for a password', password === 0, String(password));
  // Issue #29 follow-up: `hidden` must actually hide. The author stylesheet sets
  // `display` on these blocks, which outranks the user-agent `[hidden]` rule, so
  // the window showed an empty "Update result" section and a rollback line with a
  // Copy button before the console had run anything.
  const resultDisplay = await evaluate(confirm, "getComputedStyle(document.getElementById('result')).display");
  check('the result block stays invisible until a run happened', resultDisplay === 'none', resultDisplay);
  const rollbackDisplay = await evaluate(confirm, "getComputedStyle(document.getElementById('rollback')).display");
  check('the rollback line stays invisible until a failure', rollbackDisplay === 'none', rollbackDisplay);

  await evaluate(confirm, "document.getElementById('recheck').click(), null");
  await settle(200);
  check('Check again re-runs the read-only inspection', updateRechecks === 1, String(updateRechecks));

  await evaluate(confirm, "document.getElementById('close').click(), null");
  await settle(120);
  check('the update window can be dismissed', updateCloseCalls === 1, String(updateCloseCalls));

  return { confirm, probe: updateProbe };
}

/**
 * The backend turn observer preload.
 *
 * A real sandboxed window loads the shipped preload with a page that carries the
 * two chat markers DSH renders. The preload must report the initial idle state,
 * a running turn, its end, and a switch to another conversation — while the
 * page itself can see nothing of the observer.
 */
async function waitForTurnState(predicate) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const last = turnStates[turnStates.length - 1];
    if (last !== undefined && predicate(last)) return true;
    await settle(50);
  }
  return false;
}

async function checkTurnObserver() {
  const file = join(scratch, 'turn.html');
  writeFileSync(
    file,
    '<!doctype html><meta charset="utf-8"><div id="root" data-conversation-session="sess-1"></div>',
  );
  const win = await windowFor(500, 300, 'webui.js', file);
  const initial = await waitForTurnState(
    (state) => state.running === false && state.session === 'sess-1',
  );
  check('the turn observer reports the idle conversation on load', initial, JSON.stringify(turnStates));

  const exposed = await evaluate(
    win,
    "typeof window.require === 'undefined' && typeof window.ipcRenderer === 'undefined' && typeof window.process === 'undefined'",
  );
  check('the turn observer exposes nothing to the page', exposed === true, String(exposed));

  await evaluate(
    win,
    `(() => {
       const marker = document.createElement('div');
       marker.id = 'running';
       marker.setAttribute('data-chat-running', 'true');
       document.getElementById('root').appendChild(marker);
       return null;
     })()`,
  );
  const started = await waitForTurnState(
    (state) => state.running === true && state.session === 'sess-1',
  );
  check('the turn observer reports a running turn', started, JSON.stringify(turnStates));

  await evaluate(win, "document.getElementById('running')?.remove(); null");
  const ended = await waitForTurnState(
    (state) => state.running === false && state.session === 'sess-1',
  );
  check('the turn observer reports the finished turn', ended, JSON.stringify(turnStates));

  await evaluate(win, "document.getElementById('root').dataset.conversationSession = 'sess-2'; null");
  const switched = await waitForTurnState(
    (state) => state.running === false && state.session === 'sess-2',
  );
  check(
    'the turn observer reports the visible conversation id',
    switched,
    JSON.stringify(turnStates),
  );
}

/**
 * The splash sign-in form (issue #58). Runs in the real 440x320 window so a
 * layout that clips the field is caught here and not on the owner's screen.
 */
async function checkSplashAuthorize() {
  const splash = await windowFor(440, 320, 'splash.js', join(dist, 'splash', 'index.html'));
  await waitForText(splash, '#stage', 'no longer accepts');

  const visible = await evaluate(splash, "!document.getElementById('authorize').hidden");
  check('the sign-in form appears for an expired session', visible === true, String(visible));

  const inputType = await evaluate(splash, "document.getElementById('token-url').type");
  check('the field accepts the whole dsh web line', inputType === 'text', inputType);

  // The owner pastes exactly what the backend printed, prefix included. With a
  // `type="url"` field the browser refuses to submit this before our handler runs.
  const fullLine = 'dsh web: http://127.0.0.1:3080/?token=abcdef0123456789abcdef';
  await evaluate(
    splash,
    `(() => {
       const field = document.getElementById('token-url');
       field.value = ${JSON.stringify(fullLine)};
       field.dispatchEvent(new Event('input', { bubbles: true }));
       document.getElementById('authorize').requestSubmit();
       return null;
     })()`,
  );
  await settle(200);
  check(
    'submitting the pasted line reaches the main process',
    authorizations.length === 1 && authorizations[0] === fullLine,
    JSON.stringify(authorizations),
  );

  const clipped = await evaluate(
    splash,
    '(() => { const m = document.querySelector("main"); return m.scrollHeight - m.clientHeight; })()',
  );
  check('the sign-in form fits the splash window', clipped <= 1, `overflow=${clipped}`);

  // A collision or a missing runtime is not a sign-in problem.
  splash.webContents.send('shell:status', { ...splashAuthStatus, state: 'ERROR', authRequired: false, detail: 'Port 3080 is already in use.' });
  await settle(150);
  const hidden = await evaluate(splash, "document.getElementById('authorize').hidden");
  check('the form stays hidden for a collision', hidden === true, String(hidden));
}

async function writeScreenshots(bar) {
  mkdirSync(outDir, { recursive: true });

  // Issue #12: the manual update window. The checks clicked buttons, so a fresh
  // page is loaded with the same fixture IPC for the documentation image.
  const confirmShot = await windowFor(640, 620, 'update.js', join(dist, 'update', 'confirm.html'));
  await waitForText(confirmShot, '#target', updateProbe.target);
  confirmShot.moveTop();
  await settle(250);
  // The documentation capture is sized to its content so the image has no scrollbar
  // and no clipped lines; the production window keeps its own size.
  const overflow = await evaluate(
    confirmShot,
    '(() => { const m = document.querySelector("main"); return m.scrollHeight - m.clientHeight; })()',
  );
  if (overflow > 0) {
    confirmShot.setContentSize(640, 620 + Math.ceil(overflow) + 1);
    await settle(200);
  }
  writeFileSync(join(outDir, 'update-confirm.png'), (await confirmShot.webContents.capturePage()).toPNG());
  confirmShot.destroy();
  // The checks left the gear in its expanded state; screenshots show it idle.
  await evaluate(bar, "document.querySelector('#gear').setAttribute('aria-expanded','false'), null");
  const webui = await windowFor(WIDTH, HEIGHT - FOOTER_HEIGHT, 'chrome.js', join(root, 'scripts', 'mock-webui.html'));
  const webuiUrl = await capture(webui, 'webui.png');
  const barUrl = await capture(bar, 'footer.png');
  const popover = await windowFor(POPOVER.width, POPOVER.height, 'popover.js', join(dist, 'popover', 'index.html'));
  const popoverUrl = await capture(popover, 'popover.png');

  const plain = compose(
    join(scratch, 'compose-plain.html'),
    `<img src="${webuiUrl}" width="${WIDTH}"><img src="${barUrl}" width="${WIDTH}">`,
  );
  const withPopover = compose(
    join(scratch, 'compose-popover.html'),
    `<img src="${webuiUrl}" width="${WIDTH}"><img src="${barUrl}" width="${WIDTH}"><img class="pop" src="${popoverUrl}">`,
  );

  const shot = await windowFor(WIDTH, HEIGHT, 'chrome.js', plain);
  writeFileSync(join(outDir, 'footer-bar.png'), (await shot.webContents.capturePage()).toPNG());
  const shotPopover = await windowFor(WIDTH, HEIGHT, 'chrome.js', withPopover);
  writeFileSync(join(outDir, 'footer-settings.png'), (await shotPopover.webContents.capturePage()).toPNG());

  console.log(`screenshots written to ${outDir}`);
}

async function main() {
  registerIpc();
  const bar = await checkFooter();
  await checkPopover();
  await checkUpdateWindows();
  await checkSplashAuthorize();
  await checkTurnObserver();
  if (writeImages) await writeScreenshots(bar);
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    throw new Error(`${failed.length} chrome check(s) failed`);
  }
  console.log(`chrome smoke: ok (${results.length} checks)`);
}

app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    await main();
  } catch (error) {
    console.error(`chrome smoke failed: ${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
