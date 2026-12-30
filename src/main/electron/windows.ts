/**
 * BrowserWindow factory and WebUI hardening.
 *
 * The backend window has no Node integration, no address bar and an
 * exact-origin navigation allowlist. Its only preload is the one-way turn
 * observer, which exposes nothing to the page. The splash and
 * settings windows are app-owned local pages with tiny, explicit preload
 * bridges.
 */
import {
  BrowserWindow,
  WebContentsView,
  dialog,
  screen,
  session,
  shell,
  type Session,
  type WebContents,
} from 'electron';
import { join } from 'node:path';
import type { Logger } from '../core/logger.js';
import type { ShellStatus, VersionSnapshot } from '../../shared/types.js';
import { computePopoverBounds, computeViewBounds, type PopoverAnchor } from '../core/footer.js';
import {
  decideExternalHandoff,
  decideNavigation,
  decidePermission,
  decideWindowOpen,
  microphoneRequestEligible,
  type PermissionContext,
} from '../core/navigation.js';
import type { WindowEventContext, WindowEventName, WindowSurface } from '../core/diagnostics.js';
import { TurnWatcher } from '../core/turn-notify.js';
import { parseTurnSnapshot, TURN_STATE_CHANNEL } from '../../shared/turn.js';

export const PARTITION = 'persist:wsl-web-shell';

export interface WindowsOptions {
  rendererDir: string;
  preloadDir: string;
  log: Logger;
  origin(): string;
  /** True only for development builds or an explicit developer-mode opt-in. */
  devToolsEnabled: boolean;
  onRendererGone(reason: string): void;
  onExternalLink(url: string): void;
  /**
   * Windows announced a logoff/shutdown: quit gracefully instead of hiding to
   * tray, otherwise the OS force-kills the app without a clean-shutdown marker.
   */
  onSessionEnd?(): void;
  /** Window shown/hidden by the user (close to tray, tray open). */
  onVisibilityChanged(visible: boolean): void;
  /**
   * A DSH turn finished while the window was out of sight: show the Windows
   * notification. The page itself cannot ask for that permission.
   */
  onTurnFinished(): void;
  /**
   * Visibility/close events of the app-owned windows, already reduced to
   * booleans and enumerated causes so they can be logged without page content.
   */
  onWindowEvent?(context: Omit<WindowEventContext, 'quitting' | 'sessionEnding'> & {
    surface: WindowSurface;
    event: WindowEventName;
  }): void;
}

export interface SplashOptions {
  /** Focus the overlay; false keeps it behind the desktop while hidden. */
  activate: boolean;
}

export interface LoadBackendOptions {
  /** Reload even when the same origin is already loaded (after a restart). */
  force?: boolean;
}

export class Windows {
  private main: BrowserWindow | null = null;
  /** Remote WebUI rendered above the app-owned footer bar. */
  private backendView: WebContentsView | null = null;
  /** Geometry is reported once per window: it is the first thing to check when
   * the remote surface looks empty (issue #11). */
  private layoutLogged = false;
  private displayWatchInstalled = false;
  private splash: BrowserWindow | null = null;
  private settings: BrowserWindow | null = null;
  private popover: BrowserWindow | null = null;
  private popoverClosedAt = 0;
  /** Manual update window (issue #12 follow-up). */
  private updateConfirm: BrowserWindow | null = null;
  private status: ShellStatus | null = null;
  private versions: VersionSnapshot | null = null;
  /** True once the app is definitively quitting; close then really closes. */
  private quitting = false;
  /** True once Windows announced a logoff/shutdown; its close must not be blocked. */
  private sessionEnding = false;
  /** Last hand-off to the system browser, used to rate-limit remote requests. */
  private lastExternalHandoffAt = 0;
  /** Turns the visible chat's running marker into finished-turn notifications. */
  private readonly turnWatcher: TurnWatcher;

  constructor(private readonly options: WindowsOptions) {
    this.turnWatcher = new TurnWatcher({
      notify: () => this.options.onTurnFinished(),
      userIsWatching: () => this.isMainFocused(),
      debug: (message) => this.options.log.debug(message),
    });
  }

  /**
   * Create the main window once.
   *
   * The window itself is an app-owned chrome page (footer bar only); the remote
   * WebUI lives in a separate `WebContentsView` placed above the bar, so the
   * original page is never modified, wrapped or injected into.
   */
  ensureMain(): BrowserWindow {
    if (this.main !== null && !this.main.isDestroyed()) return this.main;
    const window = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 720,
      minHeight: 520,
      show: false,
      title: 'DeepSeek Harness',
      backgroundColor: '#0b0f16',
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(this.options.preloadDir, 'chrome.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        devTools: this.options.devToolsEnabled,
      },
    });
    window.setMenuBarVisibility(false);

    // The footer page is local and never navigates away or opens windows.
    window.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith('file://')) return;
      event.preventDefault();
      this.options.log.warn('footer navigation blocked');
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('render-process-gone', (_event, details) => {
      this.options.log.error(`footer renderer gone: ${details.reason}`);
    });

    window.on('close', (event) => {
      this.reportWindowEvent('main', 'close-requested', window);
      // Close hides to tray; only an explicit Quit or an OS logoff/shutdown may
      // destroy the window.
      if (this.quitting || this.sessionEnding) return;
      event.preventDefault();
      window.hide();
    });
    // Windows only: logoff/shutdown is announced before windows are closed, so
    // an OS-initiated close can be told apart from a user click on X.
    window.on('session-end', () => {
      this.sessionEnding = true;
      this.reportWindowEvent('main', 'session-end', window);
      // Stop the app-owned backend now: being killed by the OS instead would
      // skip the clean-shutdown marker and leave the backend record stale.
      this.options.onSessionEnd?.();
    });
    window.on('show', () => {
      this.reportWindowEvent('main', 'shown', window);
      this.options.onVisibilityChanged(true);
      // A view added while the window was hidden may still have no compositor
      // surface; re-assert it every time the window becomes visible.
      this.syncBackendView();
    });
    window.on('hide', () => {
      this.reportWindowEvent('main', 'hidden', window);
      this.options.onVisibilityChanged(false);
      // A popover must never float once its window is gone.
      this.closeSettingsPopover();
    });
    window.on('minimize', () => {
      // Minimised is not "hidden in tray": supervision state must not change.
      this.options.log.debug('window minimized');
      this.closeSettingsPopover();
    });
    window.on('move', () => this.closeSettingsPopover());
    // Overloaded typings: register each geometry event explicitly.
    window.on('resize', () => this.layoutMain());
    window.on('maximize', () => this.layoutMain());
    window.on('unmaximize', () => this.layoutMain());
    window.on('restore', () => this.layoutMain());
    window.on('enter-full-screen', () => this.layoutMain());
    window.on('leave-full-screen', () => this.layoutMain());
    window.on('ready-to-show', () => this.syncBackendView());
    // The footer page can finish loading after the view was attached, which
    // re-orders the window's own surface above the child view on some systems.
    window.webContents.on('did-finish-load', () => this.syncBackendView());
    this.watchDisplays();
    window.on('closed', () => {
      this.reportWindowEvent('main', 'closed', window);
      this.closeSettingsPopover();
      this.destroyBackendView();
      this.main = null;
    });
    this.main = window;
    this.layoutLogged = false;
    this.loadFooter(window);
    // The view may already exist (created by an earlier WebUI load): attaching
    // it here is what makes the remote page visible in this window.
    this.ensureBackendView();
    this.syncBackendView();
    return window;
  }

  private loadFooter(window: BrowserWindow): void {
    window.webContents.on('did-finish-load', () => {
      this.options.log.info('footer bar ready');
      this.replayFooterState();
    });
    window.loadFile(join(this.options.rendererDir, 'chrome', 'index.html')).catch((error: unknown) => {
      this.options.log.error(`footer load failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
  }

  /**
   * Remote WebUI surface with the same hardening the window carried before:
   * isolated partition, sandbox, no Node, exact-origin navigation, denied
   * popups/webviews/downloads and no DevTools in packaged builds.
   */
  private ensureBackendView(): WebContentsView {
    const existing = this.backendView;
    if (existing !== null && !existing.webContents.isDestroyed()) {
      this.attachBackendView(existing);
      return existing;
    }
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        // A one-way observer that exposes nothing to the page: it
        // reports the chat's running marker so the shell can notify when a turn
        // finishes while the window is hidden in the tray.
        preload: join(this.options.preloadDir, 'webui.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: true,
        // Hidden-to-tray windows must keep applying WebSocket-driven updates so
        // the observer sees the turn end without Chromium's timer throttling.
        backgroundThrottling: false,
        // Packaged builds keep the debugger closed unless development is explicit.
        devTools: this.options.devToolsEnabled,
      },
    });
    const contents = view.webContents;

    contents.on('will-navigate', (event, url) => {
      const decision = decideNavigation({
        url,
        origin: this.options.origin(),
        isMainFrame: true,
        isUserInitiated: false,
      });
      if (decision.action === 'allow') return;
      event.preventDefault();
      this.options.log.warn(`navigation blocked (${decision.action})`);
    });

    contents.on('will-redirect', (event, url) => {
      const decision = decideNavigation({
        url,
        origin: this.options.origin(),
        isMainFrame: true,
        isUserInitiated: false,
      });
      if (decision.action === 'allow') return;
      event.preventDefault();
      this.options.log.warn('redirect blocked');
    });

    contents.setWindowOpenHandler(({ url }) => {
      const decision = decideWindowOpen(url, this.options.origin());
      if (decision.action !== 'external') return { action: 'deny' };
      const window = this.main;
      const handoff = decideExternalHandoff({
        focused: window !== null && !window.isDestroyed() && window.isVisible() && window.isFocused(),
        lastHandoffAt: this.lastExternalHandoffAt,
        now: Date.now(),
      });
      if (handoff.action !== 'open') {
        this.options.log.warn(`external link not opened (${handoff.reason})`);
        return { action: 'deny' };
      }
      this.lastExternalHandoffAt = Date.now();
      this.options.log.info('external link handed to the system browser');
      this.options.onExternalLink(decision.url);
      return { action: 'deny' };
    });

    contents.on('will-attach-webview', (event) => {
      event.preventDefault();
      this.options.log.warn('webview attachment blocked');
    });

    contents.on('render-process-gone', (_event, details) => {
      this.options.log.error(`renderer gone: ${details.reason}`);
      this.invalidateDocumentConsent('renderer gone');
      this.turnWatcher.reset();
      this.options.onRendererGone(details.reason);
    });

    // Full page navigations (reload, backend switch) replace the document: a
    // turn state and microphone consent from the old page must not carry over.
    contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        this.turnWatcher.reset();
        this.invalidateDocumentConsent('document navigation');
      }
    });

    contents.on('destroyed', () => {
      this.invalidateDocumentConsent('backend view destroyed');
    });

    // Scoped to this WebContents, so only the backend page's observer preload
    // can feed the watcher; the page itself cannot reach this handler.
    contents.ipc.on(TURN_STATE_CHANNEL, (_event: unknown, payload: unknown) => {
      const snapshot = parseTurnSnapshot(payload);
      if (snapshot !== null) this.turnWatcher.observe(snapshot);
    });

    // A new backend view never inherits microphone consent or a prompt from an
    // older page.
    this.invalidateDocumentConsent('backend view created');
    this.backendOrigin = null;
    this.backendView = view;
    this.options.log.info('webui surface created');
    this.attachBackendView(view);
    return view;
  }

  private destroyBackendView(): void {
    this.turnWatcher.reset();
    this.invalidateDocumentConsent('backend view destroyed');
    this.backendOrigin = null;
    const view = this.backendView;
    this.backendView = null;
    this.layoutLogged = false;
    if (view === null) return;
    try {
      this.mainWindow?.contentView.removeChildView(view);
    } catch {
      // Window already gone: only the contents remain to be released.
    }
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  /** Keep the WebUI above the footer on every geometry change. */
  private layoutMain(): void {
    const window = this.mainWindow;
    const view = this.backendView;
    if (window === null || view === null || view.webContents.isDestroyed()) return;
    const size = window.getContentSize();
    const bounds = computeViewBounds(size[0] ?? 0, size[1] ?? 0);
    if (bounds.width === 0 || bounds.height === 0) return;
    view.setBounds(bounds);
    if (!this.layoutLogged) {
      this.layoutLogged = true;
      this.options.log.info(
        `webui layout: ${bounds.width}x${bounds.height} at ${bounds.x},${bounds.y} (content ${size[0]}x${size[1]})`,
      );
    }
  }

  /**
   * Attach the remote surface to the current window.
   *
   * The view can exist before its window does: the READY path loads the WebUI
   * before it shows anything, so the window is created afterwards. Attaching on
   * both paths is what keeps the remote page inside the window at all (issue
   * #11) - otherwise the window stays empty and the app-owned page shows.
   */
  private attachBackendView(view: WebContentsView): void {
    const window = this.mainWindow;
    if (window === null || view.webContents.isDestroyed()) return;
    if (window.contentView.children.includes(view)) return;
    window.contentView.addChildView(view);
    this.layoutMain();
  }

  /**
   * Re-assert the remote surface after it may have lost its compositor frame.
   *
   * A view that was attached while the window was still hidden, or a window
   * whose own page finished loading afterwards, can keep an empty surface.
   * Re-attaching makes the view the top-most child again and asks for a frame.
   */
  private syncBackendView(): void {
    this.layoutMain();
    const window = this.mainWindow;
    const view = this.backendView;
    if (window === null || view === null || view.webContents.isDestroyed()) return;
    const children = window.contentView.children;
    if (!children.includes(view)) {
      window.contentView.addChildView(view);
      this.layoutMain();
      return;
    }
    if (children[children.length - 1] === view) return;
    window.contentView.removeChildView(view);
    window.contentView.addChildView(view);
    this.layoutMain();
  }

  /**
   * Docking a laptop or moving the window across displays with different scale
   * factors changes the content geometry without a resize event on Windows.
   */
  private watchDisplays(): void {
    if (this.displayWatchInstalled) return;
    this.displayWatchInstalled = true;
    const relayout = (): void => this.syncBackendView();
    screen.on('display-metrics-changed', relayout);
    screen.on('display-added', relayout);
    screen.on('display-removed', relayout);
  }

  get settingsPopoverOpen(): boolean {
    return this.popover !== null && !this.popover.isDestroyed();
  }

  /**
   * Gear click: open the popover, or close it. A blur-close that happened a
   * moment ago is treated as the same click, so the gear toggles reliably even
   * though focusing the main window blurs the popover first.
   */
  toggleSettingsPopover(anchor: PopoverAnchor): void {
    if (this.popover !== null && !this.popover.isDestroyed()) {
      this.closeSettingsPopover();
      return;
    }
    if (Date.now() - this.popoverClosedAt < 350) return;
    this.openSettingsPopover(anchor);
  }

  openSettingsPopover(anchor: PopoverAnchor): void {
    const window = this.mainWindow;
    if (window === null || this.popover !== null) return;
    const contentBounds = window.getContentBounds();
    const workArea = screen.getDisplayMatching(contentBounds).workArea;
    const bounds = computePopoverBounds({
      anchor,
      window: { x: contentBounds.x, y: contentBounds.y },
      size: Windows.POPOVER_SIZE,
      workArea,
    });
    const popover = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      parent: window,
      title: 'DSH WSL — Settings',
      backgroundColor: '#11161f',
      hasShadow: true,
      webPreferences: {
        preload: join(this.options.preloadDir, 'popover.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        devTools: this.options.devToolsEnabled,
      },
    });
    popover.setMenuBarVisibility(false);
    popover.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popover.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith('file://')) return;
      event.preventDefault();
    });
    popover.loadFile(join(this.options.rendererDir, 'popover', 'index.html')).catch((error: unknown) => {
      this.options.log.error(`settings popover failed to load: ${error instanceof Error ? error.message : 'unknown'}`);
    });
    popover.once('ready-to-show', () => popover.show());
    popover.on('blur', () => this.closeSettingsPopover());
    popover.on('closed', () => {
      if (this.popover === popover) this.popover = null;
      this.popoverClosedAt = Date.now();
    });
    this.popover = popover;
  }

  closeSettingsPopover(): void {
    const popover = this.popover;
    if (popover === null) return;
    this.popover = null;
    this.popoverClosedAt = Date.now();
    if (!popover.isDestroyed()) popover.destroy();
  }

  private static readonly POPOVER_SIZE = { width: 360, height: 460 };


  get mainWindow(): BrowserWindow | null {
    return this.main !== null && !this.main.isDestroyed() ? this.main : null;
  }

  get settingsWindow(): BrowserWindow | null {
    return this.settings !== null && !this.settings.isDestroyed() ? this.settings : null;
  }

  setQuitting(): void {
    this.quitting = true;
  }

  private backendSession: Session | null = null;
  /** Monotonic generation of the current backend document (reload/navigation). */
  private documentGeneration = 0;
  /** Last origin this window started loading; used to detect an origin change. */
  private backendOrigin: string | null = null;
  /** Explicit microphone consent bound to one backend document and origin. */
  private microphoneGrant: {
    contents: WebContents;
    origin: string;
    generation: number;
  } | null = null;
  /** One in-flight explicit consent dialog shared by concurrent requests. */
  private microphonePrompt: {
    contents: WebContents;
    origin: string;
    generation: number;
    promise: Promise<boolean>;
  } | null = null;

  /** Any reload, navigation, recovery, origin change or view replacement. */
  private invalidateDocumentConsent(reason: string): void {
    this.documentGeneration += 1;
    if (this.microphoneGrant !== null || this.microphonePrompt !== null) {
      this.options.log.debug(`microphone consent invalidated (${reason})`);
    }
    this.microphoneGrant = null;
    this.microphonePrompt = null;
  }

  /**
   * Harden the shared session: deny permissions outside the allowlist.
   * Must be called after `app.whenReady()`; repeated calls return the same
   * configured session.
   */
  configureSession(): Session {
    if (this.backendSession !== null) return this.backendSession;
    const backendSession = session.fromPartition(PARTITION);
    backendSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      this.handlePermissionRequest(webContents, permission, details, callback);
    });
    backendSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
      this.permissionAllowed(webContents, permission, details, requestingOrigin),
    );
    backendSession.on('will-download', (event) => {
      // Downloads from backend content are not part of the product.
      event.preventDefault();
      this.options.log.warn('download blocked');
    });
    this.backendSession = backendSession;
    return backendSession;
  }

  private hasMicrophoneConsent(webContents: WebContents | null, origin: string): boolean {
    const grant = this.microphoneGrant;
    const backend = this.backendView;
    return (
      grant !== null &&
      grant.generation === this.documentGeneration &&
      grant.origin === origin &&
      grant.contents === webContents &&
      backend !== null &&
      backend.webContents === webContents &&
      webContents !== null &&
      !webContents.isDestroyed()
    );
  }

  /**
   * Permission checks are synchronous and never show UI. Microphone access is
   * allowed only after the user explicitly allowed it for this exact view and
   * origin; fullscreen and sanitized clipboard writes use the trusted-origin
   * rules as before.
   */
  private permissionAllowed(
    webContents: WebContents | null,
    permission: string,
    details: unknown,
    requestingOrigin: string | null,
  ): boolean {
    const backend = this.backendView;
    const activeOrigin = this.options.origin();
    return decidePermission({
      permission,
      details,
      activeOrigin,
      fromBackendContents: backend !== null && webContents === backend.webContents,
      windowVisible: this.isMainVisible(),
      requestingOrigin,
      userConsent: this.hasMicrophoneConsent(webContents, activeOrigin),
    });
  }

  /**
   * Permission requests use the same trust boundary, but a microphone request
   * from the trusted visible voice scenario shows an explicit Allow/Deny dialog
   * (Deny is the default and cancel action). Only a user click can establish the
   * grant; the trusted context is revalidated after the dialog resolves.
   */
  private handlePermissionRequest(
    webContents: WebContents,
    permission: string,
    details: unknown,
    callback: (permissionGranted: boolean) => void,
  ): void {
    const backend = this.backendView;
    const activeOrigin = this.options.origin();
    if (
      (this.microphonePrompt !== null && this.microphonePrompt.origin !== activeOrigin) ||
      (this.microphoneGrant !== null && this.microphoneGrant.origin !== activeOrigin)
    ) {
      this.invalidateDocumentConsent('origin changed');
    }
    const generation = this.documentGeneration;
    const base = {
      permission,
      details,
      activeOrigin,
      fromBackendContents: backend !== null && webContents === backend.webContents,
      windowVisible: this.isMainVisible(),
      requestingOrigin: null,
    };
    const alreadyGranted = this.hasMicrophoneConsent(webContents, activeOrigin);
    if (permission !== 'media' || alreadyGranted) {
      callback(decidePermission({ ...base, userConsent: alreadyGranted }));
      return;
    }
    if (!microphoneRequestEligible(base)) {
      callback(false);
      return;
    }
    const currentDocument = (): boolean =>
      this.documentGeneration === generation &&
      this.options.origin() === activeOrigin &&
      this.backendView?.webContents === webContents &&
      !webContents.isDestroyed();
    const pending = this.microphonePrompt;
    if (
      pending !== null &&
      pending.contents === webContents &&
      pending.origin === activeOrigin &&
      pending.generation === generation
    ) {
      void pending.promise.then(
        (granted) => callback(granted && currentDocument()),
        () => callback(false),
      );
      return;
    }
    if (pending !== null) {
      // A new document must not share an older page's still-open prompt.
      this.microphonePrompt = null;
    }
    const promise = this.askMicrophoneConsent(webContents, base, generation);
    this.microphonePrompt = { contents: webContents, origin: activeOrigin, generation, promise };
    void promise.then(
      (granted) => {
        if (this.microphonePrompt?.promise === promise) this.microphonePrompt = null;
        callback(granted && currentDocument());
      },
      () => {
        if (this.microphonePrompt?.promise === promise) this.microphonePrompt = null;
        callback(false);
      },
    );
  }

  private async askMicrophoneConsent(
    webContents: WebContents,
    base: Omit<PermissionContext, 'userConsent'>,
    generation: number,
  ): Promise<boolean> {
    const parent = this.mainWindow;
    if (parent === null || webContents.isDestroyed()) return false;
    this.options.log.info('microphone permission requested; waiting for explicit user decision');
    let response: { response: number };
    try {
      response = await dialog.showMessageBox(parent, {
        type: 'question',
        buttons: ['Allow microphone', 'Deny'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'DSH WSL microphone access',
        message: 'Allow this WebUI to use the microphone?',
        detail: `Only the local WebUI at ${base.activeOrigin} is asking. Allow only if you started voice input.`,
      });
    } catch {
      this.options.log.warn('microphone permission prompt failed');
      return false;
    }
    if (response.response !== 0) {
      this.options.log.info('microphone permission denied by user');
      return false;
    }
    const backend = this.backendView;
    const origin = this.options.origin();
    if (
      this.documentGeneration !== generation ||
      backend === null ||
      webContents.isDestroyed() ||
      backend.webContents !== webContents ||
      origin !== base.activeOrigin ||
      !microphoneRequestEligible({
        ...base,
        activeOrigin: origin,
        fromBackendContents: backend.webContents === webContents,
        windowVisible: this.isMainVisible(),
      })
    ) {
      this.options.log.warn('microphone permission decision discarded because the trusted WebUI context changed');
      return false;
    }
    this.microphoneGrant = { contents: webContents, origin: base.activeOrigin, generation };
    this.options.log.info('microphone permission granted by user');
    return true;
  }

  showMain(): void {
    const window = this.ensureMain();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  hideMain(): void {
    this.mainWindow?.hide();
  }

  isMainVisible(): boolean {
    const window = this.mainWindow;
    return window !== null && window.isVisible();
  }

  /** True only while the owner is actually looking at the app window. */
  isMainFocused(): boolean {
    const window = this.mainWindow;
    return window !== null && window.isVisible() && window.isFocused();
  }

  /**
   * Splash doubles as the reconnect overlay while the backend recovers.
   * When the app is hidden it is created without activation, so an always-on-top
   * window never pops over the desktop uninvited. An existing overlay is only
   * raised on an activating call; a status update without activation must not
   * hide an overlay the user explicitly opened from the tray.
   */
  showSplash(options: SplashOptions): void {
    if (this.splash !== null && !this.splash.isDestroyed()) {
      if (options.activate) {
        this.splash.show();
        this.splash.focus();
      }
      if (this.status !== null) this.publishStatus(this.status);
      return;
    }
    const window = new BrowserWindow({
      width: 440,
      height: 320,
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#0b0f16',
      title: 'DSH WSL',
      webPreferences: {
        preload: join(this.options.preloadDir, 'splash.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        devTools: this.options.devToolsEnabled,
      },
    });
    window.loadFile(join(this.options.rendererDir, 'splash', 'index.html')).catch((error: unknown) => {
      this.options.log.error(`splash load failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
    window.once('ready-to-show', () => {
      if (options.activate) window.show();
      if (this.status !== null) this.publishStatus(this.status);
    });
    window.on('show', () => this.reportWindowEvent('splash', 'shown', window));
    window.on('hide', () => this.reportWindowEvent('splash', 'hidden', window));
    window.on('close', () => this.reportWindowEvent('splash', 'close-requested', window));
    window.on('closed', () => {
      this.reportWindowEvent('splash', 'closed', window);
      this.splash = null;
    });
    this.splash = window;
  }

  /** Diagnostics only: never throws, never carries window content. */
  private reportWindowEvent(
    surface: WindowSurface,
    event: WindowEventName,
    window: BrowserWindow,
  ): void {
    const report = this.options.onWindowEvent;
    if (report === undefined) return;
    try {
      if (window.isDestroyed()) return;
      report({ surface, event, visible: window.isVisible(), focused: window.isFocused() });
    } catch {
      // Diagnostics must never affect window behaviour.
    }
  }

  /** Hide the overlay without destroying it (window sent to tray). */
  hideSplash(): void {
    if (this.splash !== null && !this.splash.isDestroyed()) this.splash.hide();
  }

  closeSplash(): void {
    if (this.splash !== null && !this.splash.isDestroyed()) this.splash.destroy();
    this.splash = null;
  }

  openSettings(): void {
    const existing = this.settingsWindow;
    if (existing !== null) {
      existing.show();
      existing.focus();
      return;
    }
    const parent = this.mainWindow;
    const window = new BrowserWindow({
      width: 620,
      height: 700,
      resizable: false,
      minimizable: true,
      maximizable: false,
      fullscreenable: false,
      title: 'DSH WSL — Settings',
      backgroundColor: '#0b0f16',
      parent: parent ?? undefined,
      webPreferences: {
        preload: join(this.options.preloadDir, 'settings.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        devTools: this.options.devToolsEnabled,
      },
    });
    window.setMenuBarVisibility(false);
    window.loadFile(join(this.options.rendererDir, 'settings', 'index.html')).catch((error: unknown) => {
      this.options.log.error(`settings load failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
    window.once('ready-to-show', () => window.show());
    window.on('closed', () => {
      this.settings = null;
    });
    this.settings = window;
  }

  publishStatus(status: ShellStatus): void {
    this.status = status;
    // Every window that renders `shell:status` must be in this list, otherwise a
    // window opened while the backend changes state keeps showing a stale label.
    // The settings popover is a separate window and subscribes to the same channel.
    for (const window of [this.main, this.splash, this.settings, this.popover]) {
      if (window === null || window.isDestroyed() || window.webContents.isDestroyed()) continue;
      window.webContents.send('shell:status', status);
    }
  }

  /** Push the installed/upstream version snapshot to the footer. */
  publishVersions(snapshot: VersionSnapshot): void {
    this.versions = snapshot;
    const window = this.mainWindow;
    if (window === null || window.webContents.isDestroyed()) return;
    window.webContents.send('footer:versions', snapshot);
  }

  /** Re-send the current status and versions after a (re)load of the footer. */
  private replayFooterState(): void {
    const window = this.mainWindow;
    if (window === null || window.webContents.isDestroyed()) return;
    if (this.status !== null) window.webContents.send('shell:status', this.status);
    if (this.versions !== null) window.webContents.send('footer:versions', this.versions);
  }

  private loadInFlight: Promise<void> | null = null;

  /**
   * Load (or reload) the original WebUI.
   *
   * After a backend restart the same URL may still be "loaded" while the session
   * behind it is gone, so recovery passes `force`. Concurrent requests share one
   * navigation instead of racing, and the page is never replaced by a local
   * substitute UI.
   */
  async loadBackend(origin: string, options: LoadBackendOptions = {}): Promise<void> {
    const view = this.ensureBackendView();
    const contents = view.webContents;
    const target = `${origin}/`;
    const current = contents.getURL();
    const alreadyThere = current === target || current === origin;
    const originChanged = this.backendOrigin !== null && this.backendOrigin !== origin;
    // Explicit consent belongs to one backend document: a forced reload,
    // recovery, new navigation or origin change invalidates every pending and
    // recorded decision before the old page can answer again.
    if (options.force === true || originChanged || !alreadyThere) {
      this.invalidateDocumentConsent(
        options.force === true ? 'forced reload' : originChanged ? 'origin change' : 'document load',
      );
    }
    this.backendOrigin = origin;
    if (alreadyThere && options.force !== true) return;
    this.turnWatcher.reset();
    if (this.loadInFlight !== null) {
      // Never race two navigations; a forced reload still happens afterwards,
      // because the in-flight document may predate the backend restart.
      await this.loadInFlight;
      if (options.force !== true) return;
    }
    const navigation = contents
      .loadURL(target)
      .then(() => undefined)
      .catch((error: unknown) => {
        this.options.log.error(`WebUI load failed: ${error instanceof Error ? error.name : 'unknown'}`);
      });
    this.loadInFlight = navigation;
    try {
      await navigation;
    } finally {
      if (this.loadInFlight === navigation) this.loadInFlight = null;
    }
  }

  openExternal(url: string): void {
    if (!/^https:\/\//i.test(url)) return;
    void shell.openExternal(url).catch(() => {
      this.options.log.warn('external browser hand-off failed');
    });
  }

  closeSettingsWindow(): void {
    this.settingsWindow?.close();
  }

  get updateConfirmOpen(): boolean {
    return this.updateConfirm !== null && !this.updateConfirm.isDestroyed();
  }

  /**
   * Manual update window: installed and available version plus the commands the
   * owner runs in a WSL terminal. It never starts, stops or installs anything.
   */
  openUpdateConfirm(): void {
    if (this.updateConfirmOpen) {
      this.updateConfirm?.show();
      this.updateConfirm?.focus();
      return;
    }
    const window = this.createUpdateWindow();
    window.on('closed', () => {
      this.updateConfirm = null;
    });
    this.updateConfirm = window;
  }

  /**
   * The manual update page with the same hardening as the settings window:
   * sandboxed, context-isolated, no navigation, no popups.
   */
  private createUpdateWindow(): BrowserWindow {
    const parent = this.mainWindow;
    const window = new BrowserWindow({
      width: 640,
      height: 620,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'DSH WSL — Update DeepSeek Harness',
      backgroundColor: '#0b0f16',
      parent: parent ?? undefined,
      modal: parent !== null,
      show: false,
      webPreferences: {
        preload: join(this.options.preloadDir, 'update.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        devTools: this.options.devToolsEnabled,
      },
    });
    window.setMenuBarVisibility(false);
    window.webContents.on('will-navigate', (event) => {
      event.preventDefault();
      this.options.log.warn('update window navigation blocked');
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window
      .loadFile(join(this.options.rendererDir, 'update', 'confirm.html'))
      .catch((error: unknown) => {
        this.options.log.error(`update window load failed: ${error instanceof Error ? error.message : 'unknown'}`);
      });
    window.once('ready-to-show', () => window.show());
    return window;
  }

  /** Dismiss the manual update window; it owns no running work. */
  closeUpdateConfirm(): void {
    if (this.updateConfirm !== null && !this.updateConfirm.isDestroyed()) this.updateConfirm.destroy();
    this.updateConfirm = null;
  }

  destroyAll(): void {
    this.setQuitting();
    this.closeSettingsPopover();
    this.closeUpdateConfirm();
    this.destroyBackendView();
    for (const window of [this.settings, this.splash, this.main]) {
      if (window !== null && !window.isDestroyed()) window.destroy();
    }
    this.settings = null;
    this.splash = null;
    this.main = null;
  }
}
