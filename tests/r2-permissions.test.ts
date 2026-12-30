/**
 * R2 / P2-1: permissions belong only to the single trusted backend WebContents
 * on the exact active loopback origin, main frame. Everything else is denied by
 * default. These are pure policy and source-wiring checks with benign fixtures;
 * no audio device is opened.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decidePermission, microphoneRequestEligible } from '../src/main/core/navigation.js';

const ORIGIN = 'http://127.0.0.1:3080';

interface PermissionContext {
  permission: string;
  details?: unknown;
  activeOrigin: string;
  fromBackendContents: boolean;
  windowVisible: boolean;
  requestingOrigin: string | null;
  userConsent: boolean;
}

function context(overrides: Partial<PermissionContext> = {}): PermissionContext {
  return {
    permission: 'media',
    details: {
      isMainFrame: true,
      requestingUrl: `${ORIGIN}/`,
      securityOrigin: ORIGIN,
      mediaTypes: ['audio'],
    },
    activeOrigin: ORIGIN,
    fromBackendContents: true,
    windowVisible: true,
    requestingOrigin: ORIGIN,
    userConsent: true,
    ...overrides,
  };
}

describe('R2 permission policy', () => {
  it('allows trusted loopback voice only from the backend main frame', () => {
    expect(decidePermission(context() as never)).toBe(true);
    // Permission request handler shape: no requestingOrigin argument, same
    // exact origin is bound by requestingUrl/securityOrigin.
    expect(
      decidePermission(
        context({
          requestingOrigin: null,
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: ORIGIN,
            mediaTypes: ['audio'],
          },
        }) as never,
      ),
    ).toBe(true);
    // Check handler shape: mediaType instead of mediaTypes.
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/chat`,
            securityOrigin: ORIGIN,
            mediaType: 'audio',
          },
        }) as never,
      ),
    ).toBe(true);
  });

  it('denies unknown WebContents, cross-origin frames and unconfirmed frames', () => {
    expect(decidePermission(context({ fromBackendContents: false }) as never)).toBe(false);
    expect(decidePermission(context({ requestingOrigin: 'http://127.0.0.1:3081' }) as never)).toBe(false);
    expect(decidePermission(context({ requestingOrigin: 'http://localhost:3080' }) as never)).toBe(false);
    expect(decidePermission(context({ requestingOrigin: '' }) as never)).toBe(false);
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: 'http://127.0.0.1:3081/',
            securityOrigin: ORIGIN,
            mediaTypes: ['audio'],
          },
        }) as never,
      ),
    ).toBe(false);
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: 'https://evil.example',
            mediaTypes: ['audio'],
          },
        }) as never,
      ),
    ).toBe(false);
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: ORIGIN,
            embeddingOrigin: 'https://evil.example',
            mediaTypes: ['audio'],
          },
        }) as never,
      ),
    ).toBe(false);
    for (const isMainFrame of [false, undefined, null, 'true']) {
      expect(
        decidePermission(
          context({
            details: {
              isMainFrame,
              requestingUrl: `${ORIGIN}/`,
              securityOrigin: ORIGIN,
              mediaTypes: ['audio'],
            },
          }) as never,
        ),
        `isMainFrame=${String(isMainFrame)}`,
      ).toBe(false);
    }
  });

  it('denies missing or invalid details and invalid active origins', () => {
    for (const details of [undefined, null, 'audio', 42, [], {}]) {
      expect(decidePermission(context({ details }) as never)).toBe(false);
    }
    for (const details of [
      { isMainFrame: true },
      { isMainFrame: true, requestingUrl: 'not a url' },
      { isMainFrame: true, requestingUrl: `${ORIGIN}/`, securityOrigin: 7 },
      { isMainFrame: true, requestingUrl: 'https://127.0.0.1:3080/' },
      { isMainFrame: true, requestingUrl: 'http://user:pw@127.0.0.1:3080/' },
    ]) {
      expect(decidePermission(context({ details }) as never)).toBe(false);
    }
    for (const activeOrigin of [
      '',
      'http://localhost:3080',
      'https://127.0.0.1:3080',
      'http://127.0.0.1',
      `${ORIGIN}/path`,
      `${ORIGIN}/?x=1`,
    ]) {
      expect(decidePermission(context({ activeOrigin }) as never), activeOrigin).toBe(false);
    }
  });

  it('keeps voice to microphone audio and refuses combined or unknown media', () => {
    const deniedMedia = [
      ['video'],
      ['audio', 'video'],
      ['audio', 'unknown'],
      ['unknown'],
      [],
      undefined,
      'audio',
    ];
    for (const mediaTypes of deniedMedia) {
      expect(
        decidePermission(
          context({
            details: { isMainFrame: true, requestingUrl: `${ORIGIN}/`, securityOrigin: ORIGIN, mediaTypes },
          }) as never,
        ),
        `mediaTypes=${JSON.stringify(mediaTypes)}`,
      ).toBe(false);
    }
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: ORIGIN,
            mediaType: 'unknown',
          },
        }) as never,
      ),
    ).toBe(false);
  });

  it('keeps the fullscreen and sanitized clipboard allowlist, nothing wider', () => {
    for (const permission of ['fullscreen', 'clipboard-sanitized-write']) {
      expect(
        decidePermission(
          context({
            permission,
            details: { isMainFrame: true, requestingUrl: `${ORIGIN}/` },
          }) as never,
        ),
      ).toBe(true);
      expect(
        decidePermission(
          context({
            permission,
            details: { isMainFrame: true, requestingUrl: 'http://127.0.0.1:3081/' },
          }) as never,
        ),
      ).toBe(false);
    }
    for (const permission of [
      'geolocation',
      'notifications',
      'midi',
      'openExternal',
      'clipboard-read',
      'display-capture',
      'camera',
      'unknown',
    ]) {
      expect(
        decidePermission(
          context({
            permission,
            details: { isMainFrame: true, requestingUrl: `${ORIGIN}/` },
          }) as never,
        ),
      ).toBe(false);
    }
  });


  it('requires explicit user consent even when the window is visible and the trusted context holds', () => {
    expect(decidePermission(context({ userConsent: false }) as never)).toBe(false);
    expect(decidePermission(context({ windowVisible: true, userConsent: false }) as never)).toBe(false);
    expect(decidePermission(context({ windowVisible: true, userConsent: true }) as never)).toBe(true);
    // Consent never widens the origin/frame/media boundaries.
    expect(
      decidePermission(context({ userConsent: true, requestingOrigin: 'http://127.0.0.1:3081' }) as never),
    ).toBe(false);
    expect(
      decidePermission(
        context({
          userConsent: true,
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: ORIGIN,
            mediaTypes: ['audio', 'video'],
          },
        }) as never,
      ),
    ).toBe(false);
    expect(decidePermission(context({ userConsent: true, windowVisible: false }) as never)).toBe(false);
    expect(microphoneRequestEligible(context({ userConsent: false }) as never)).toBe(true);
    expect(microphoneRequestEligible(context({ windowVisible: false }) as never)).toBe(false);
    expect(microphoneRequestEligible(context({ fromBackendContents: false }) as never)).toBe(false);
  });

  it('refuses microphone access while the app window is hidden', () => {
    expect(decidePermission(context({ windowVisible: false }) as never)).toBe(false);
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: ORIGIN,
            mediaTypes: ['audio'],
          },
        }) as never,
      ),
    ).toBe(true);
  });

  it('accepts exactly one trailing slash in Chromium origin serializations and nothing looser', () => {
    const slashContext = (overrides: Partial<PermissionContext> = {}): PermissionContext =>
      context({
        details: {
          isMainFrame: true,
          requestingUrl: `${ORIGIN}/`,
          securityOrigin: `${ORIGIN}/`,
          mediaTypes: ['audio'],
        },
        requestingOrigin: `${ORIGIN}/`,
        ...overrides,
      });
    // Shape observed from the real Electron permission handlers.
    expect(microphoneRequestEligible(slashContext() as never)).toBe(true);
    expect(decidePermission(slashContext() as never)).toBe(true);
    expect(decidePermission(slashContext({ requestingOrigin: null }) as never)).toBe(true);
    expect(decidePermission(slashContext({ userConsent: false }) as never)).toBe(false);
    expect(
      decidePermission(
        context({
          details: {
            isMainFrame: true,
            requestingUrl: `${ORIGIN}/`,
            securityOrigin: `${ORIGIN}/`,
            embeddingOrigin: `${ORIGIN}/`,
            mediaTypes: ['audio'],
          },
        }) as never,
      ),
    ).toBe(true);

    const rejected = [
      `${ORIGIN}//`,
      `${ORIGIN}/path`,
      `${ORIGIN}/?x=1`,
      `${ORIGIN}/#x`,
      `${ORIGIN}/ `,
      'http://localhost:3080/',
      'http://127.0.0.1:3081/',
      'https://127.0.0.1:3080/',
      'http://127.0.0.1:3080.evil/',
      'http://127.0.0.1:3080@evil.example/',
    ];
    for (const origin of rejected) {
      expect(
        decidePermission(
          slashContext({
            requestingOrigin: origin,
            details: {
              isMainFrame: true,
              requestingUrl: `${ORIGIN}/`,
              securityOrigin: `${ORIGIN}/`,
              mediaTypes: ['audio'],
            },
          }) as never,
        ),
        `requestingOrigin=${origin}`,
      ).toBe(false);
      expect(
        decidePermission(
          context({
            details: {
              isMainFrame: true,
              requestingUrl: `${ORIGIN}/`,
              securityOrigin: origin,
              mediaTypes: ['audio'],
            },
          }) as never,
        ),
        `securityOrigin=${origin}`,
      ).toBe(false);
      expect(
        decidePermission(
          context({
            details: {
              isMainFrame: true,
              requestingUrl: `${ORIGIN}/`,
              securityOrigin: `${ORIGIN}/`,
              embeddingOrigin: origin,
              mediaTypes: ['audio'],
            },
          }) as never,
        ),
        `embeddingOrigin=${origin}`,
      ).toBe(false);
    }
  });

  it('binds both Electron handlers to the current backend view and active origin', () => {
    const windows = readFileSync(new URL('../src/main/electron/windows.ts', import.meta.url), 'utf8');
    expect(windows).toContain('private permissionAllowed(');
    expect(windows).toMatch(/webContents\s*===\s*backend\.webContents/);
    expect(windows).toContain('const activeOrigin = this.options.origin()');
    expect(windows).toContain('activeOrigin,');
    expect(windows).toContain('fromBackendContents:');
    expect(windows).toContain('windowVisible: this.isMainVisible()');
    expect(windows).toContain('this.handlePermissionRequest(webContents, permission, details, callback)');
    expect(windows).toContain("this.permissionAllowed(webContents, permission, details, requestingOrigin)");
    expect(windows).not.toContain('callback(decidePermission(permission, details))');
    expect(windows).not.toContain('decidePermission(permission, details),');
    expect(windows).toContain('userConsent: this.hasMicrophoneConsent(webContents, activeOrigin)');
    expect(windows).toContain('microphoneRequestEligible(base)');
    expect(windows).toContain('dialog.showMessageBox(parent, {');
    expect(windows).toContain('defaultId: 1');
    expect(windows).toContain('cancelId: 1');
    expect(windows).not.toContain('userConsent: this.isMainVisible()');
    expect(windows).not.toContain('userConsent: this.isMainFocused()');
    // The view keeps its hardened Chromium settings.
    expect(windows).toContain('sandbox: true');
    expect(windows).toContain('webSecurity: true');
    expect(windows).toContain('nodeIntegration: false');
  });
});
