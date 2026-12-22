/**
 * One-way turn-state observer for the backend WebUI.
 *
 * Runs in the isolated world of the remote page (sandboxed, contextIsolation)
 * and exposes nothing to the page: no contextBridge, no globals, no Node API.
 * All it does is read two stable DOM markers of the chat UI — the running
 * indicator and the visible conversation's session id — and send them to the
 * main process when they change, so the shell can announce a finished turn
 * while its window is hidden in the tray.
 */
import { ipcRenderer } from 'electron';
import { TURN_STATE_CHANNEL, type TurnSnapshot } from '../shared/turn.js';

const RUNNING_SELECTOR = '[data-chat-running="true"]';
const SESSION_SELECTOR = '[data-conversation-session]';
/** Streaming answers mutate the DOM constantly; one read per interval is enough. */
const REPORT_INTERVAL_MS = 100;

function activeRoot(): HTMLElement | null {
  const roots = Array.from(document.querySelectorAll<HTMLElement>(SESSION_SELECTOR));
  const withRunning = roots.find((root) => root.querySelector(RUNNING_SELECTOR) !== null);
  if (withRunning !== undefined) return withRunning;
  return roots.find((root) => root.getClientRects().length > 0) ?? roots[0] ?? null;
}

function readSnapshot(): TurnSnapshot {
  const root = activeRoot();
  if (root === null) {
    return { running: document.querySelector(RUNNING_SELECTOR) !== null, session: null };
  }
  return {
    running: root.querySelector(RUNNING_SELECTOR) !== null,
    session: root.dataset.conversationSession ?? null,
  };
}

let lastKey: string | null = null;
let scheduled: ReturnType<typeof setTimeout> | null = null;

function send(force = false): void {
  scheduled = null;
  const snapshot = readSnapshot();
  const key = `${snapshot.running ? '1' : '0'}|${snapshot.session ?? ''}`;
  if (!force && key === lastKey) return;
  lastKey = key;
  ipcRenderer.send(TURN_STATE_CHANNEL, snapshot);
}

function onChange(): void {
  if (scheduled !== null) return;
  scheduled = setTimeout(() => send(), REPORT_INTERVAL_MS);
}

function start(): void {
  const target = document.documentElement ?? document;
  const observer = new MutationObserver(onChange);
  observer.observe(target, {
    attributes: true,
    attributeFilter: ['data-chat-running', 'data-conversation-session'],
    childList: true,
    subtree: true,
  });
  send(true);
}

if (document.documentElement !== null) start();
else document.addEventListener('DOMContentLoaded', start, { once: true });
