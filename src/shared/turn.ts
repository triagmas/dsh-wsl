/**
 * Turn-state contract between the WebUI observer preload and the main process
 *.
 *
 * The backend page sends one object: whether its chat currently shows the
 * running marker and which conversation is visible. Both fields are needed so a
 * switch to another session is not mistaken for a finished turn.
 */
export const TURN_STATE_CHANNEL = 'webui:turn-state';

export interface TurnSnapshot {
  running: boolean;
  session: string | null;
}

/** Accepts only the documented shape from the renderer; anything else is dropped. */
export function parseTurnSnapshot(value: unknown): TurnSnapshot | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as { running?: unknown; session?: unknown };
  if (typeof record.running !== 'boolean') return null;
  if (record.session !== null && typeof record.session !== 'string') return null;
  if (typeof record.session === 'string') {
    if (record.session.length > 200) return null;
    if (/[\u0000-\u001f]/.test(record.session)) return null;
  }
  return { running: record.running, session: record.session as string | null };
}
