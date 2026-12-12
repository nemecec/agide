/// <reference lib="es2024.string" />
import { realpathSync, statSync } from 'node:fs';
import { summaryTextOf } from '../summary/summaryText';
import { SessionError } from './types';
import type { PermissionMode, SessionAdoptInput, SessionEvent, SessionId, SessionInfo, SessionRecord } from './types';

export const validId = (id: string): boolean => typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(id);

export function hasCaseAlias(id: SessionId, ids: Iterable<SessionId>): boolean {
  const folded = id.toLowerCase();
  for (const other of ids) {
    if (other !== id && validId(other) && other.toLowerCase() === folded) return true;
  }
  return false;
}

export function createSessionId(requested: SessionId | undefined, generate: () => SessionId): SessionId {
  const id = requested ?? generate();
  if (!validId(id)) throw new SessionError('invalid_input', 'invalid session id');
  return id;
}

export function validAdoptionIds(id: SessionId, forkFrom?: SessionId): boolean {
  return validId(id) && (forkFrom === undefined || (validId(forkFrom) && forkFrom.toLowerCase() !== id.toLowerCase()));
}

export function sessionDirectory(path: string, errorCode: 'invalid_input' | 'launch_failed'): string {
  try {
    const cwd = realpathSync.native(path);
    if (statSync(cwd).isDirectory()) return cwd;
  } catch {
    // Report the same error for missing and unreadable directories.
  }
  throw new SessionError(errorCode, 'the session working directory must exist and be a directory');
}

export function adoptedSession(input: SessionAdoptInput, defaultMode: PermissionMode): SessionRecord {
  if (!validAdoptionIds(input.id, input.forkFrom)) throw new SessionError('invalid_input', 'invalid session or fork parent id');
  return {
    id: input.id,
    folderId: input.folderId,
    cwd: sessionDirectory(input.cwd, 'invalid_input'),
    title: summaryTextOf(input.title.toWellFormed(), 4096) || 'Claude session',
    ...(input.forkFrom === undefined ? {} : { forkFrom: input.forkFrom }),
    ...(input.importId === undefined ? {} : { importId: input.importId }),
    launchPath: 'pty',
    permissionMode: input.permissionMode ?? defaultMode,
    status: 'exited',
    createdAt: new Date().toISOString(),
  };
}

export type TranscriptExists = (id: SessionId, onError?: 'throw') => boolean;

export function requireFreeTranscript(id: SessionId, exists: TranscriptExists | undefined): void {
  if (!exists) return;
  let occupied: boolean;
  try {
    occupied = exists(id, 'throw');
  } catch {
    throw new SessionError('invalid_input', 'could not check the child transcript');
  }
  if (occupied) throw new SessionError('invalid_input', 'the child transcript is in use');
}

export function checkFork(info: SessionRecord, transcriptExists?: (id: SessionId) => boolean): SessionRecord {
  if (info.forkFrom === undefined || !transcriptExists?.(info.id)) return info;
  const { forkFrom: _parent, ...completed } = info;
  return completed;
}

export function publicSession({ forkFrom: _parent, importId: _job, ...session }: SessionRecord): SessionInfo {
  return session;
}

export function publicSessionEvent(event: SessionEvent): SessionEvent {
  return 'session' in event ? { ...event, session: publicSession(event.session) } : event;
}
