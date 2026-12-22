/**
 * the one-way turn observer and the Windows notification wiring.
 *
 * Source-level checks in the style of r09: the backend WebUI gets an observer
 * preload that exposes nothing to the page, the main process validates the
 * message and only ever shows a notification from the main process itself (the
 * page keeps its denied `notifications` permission).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('turn-finished notification wiring', () => {
  const preload = read('src/preload/webui.ts');
  const windows = read('src/main/electron/windows.ts');
  const index = read('src/main/index.ts');
  const build = read('scripts/build.mjs');

  it('gives the backend page an observer preload that exposes nothing', () => {
    // No bridge: the page must not be able to call or see this code.
    expect(preload).not.toMatch(/contextBridge\s*\./);
    expect(preload).not.toMatch(/exposeInMainWorld\s*\(/);
    expect(preload).not.toContain('window.');
    // It only sends the documented one-way channel.
    expect(preload).toContain('ipcRenderer.send(TURN_STATE_CHANNEL');
    expect(preload).toContain("from '../shared/turn.js'");
    expect(read('src/shared/turn.ts')).toContain("'webui:turn-state'");
    // It reads only the two DOM markers, never cookies or storage.
    expect(preload).toContain('data-chat-running');
    expect(preload).toContain('data-conversation-session');
    expect(preload).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    expect(build).toContain("src/preload/webui.ts");
    expect(build).toContain("preload/webui.js");
  });

  it('keeps the backend view sandboxed and attaches the observer preload', () => {
    expect(windows).toContain("preload: join(this.options.preloadDir, 'webui.js')");
    expect(windows).toContain('nodeIntegration: false');
    expect(windows).toContain('contextIsolation: true');
    expect(windows).toContain('sandbox: true');
    // Hidden-to-tray pages must keep updating their DOM for the observer.
    expect(windows).toContain('backgroundThrottling: false');
  });

  it('only accepts turn state from the backend view contents', () => {
    expect(windows).toContain('contents.ipc.on(TURN_STATE_CHANNEL');
    expect(windows).toContain('parseTurnSnapshot');
    expect(windows).toContain('this.turnWatcher.observe(');
    expect(windows).toContain('this.turnWatcher.reset()');
    expect(windows).toContain('isMainFocused');
  });

  it('shows the notification from the main process and opens the window on click', () => {
    expect(index).toContain('Notification');
    expect(index).toContain('Notification.isSupported()');
    expect(index).toContain("notification.on('click'");
    expect(index).toContain('windows.showMain()');
    expect(index).toContain('onTurnFinished');
    // The page still cannot ask for the browser notification permission.
    expect(read('src/main/core/navigation.ts')).toContain('notifications and device access stay denied');
  });
});
