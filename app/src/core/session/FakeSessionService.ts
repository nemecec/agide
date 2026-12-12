import { adoptedSession, checkFork, createSessionId, hasCaseAlias, publicSessionEvent, requireFreeTranscript, sessionDirectory, validAdoptionIds, type TranscriptExists } from './adoption';
import { randomUUID } from 'node:crypto';
import { EventBus, type Unsubscribe } from '../events/EventBus';
import {
  SessionError,
  type SessionAdoptInput,
  type SessionCreateInput,
  type SessionEvent,
  type SessionId,
  type PermissionMode,
  type SessionRecord,
  type SessionService,
  type SessionStatus,
  type TextDelivery,
  type TypingGuard,
} from './types';

/**
 * A `SessionService` without processes, for unit tests and UI work. A created session is `idle` at once.
 * `sendText` echoes the text as output and passes through `busy` back to `idle`.
 */
export class FakeSessionService implements SessionService {
  private readonly sessions = new Map<SessionId, SessionRecord>();
  private readonly events = new EventBus<SessionEvent>();
  readonly written: { id: SessionId; data: string }[] = [];

  constructor(private readonly newId: () => SessionId = randomUUID, private readonly transcriptExists?: TranscriptExists) {}

  adopt(input: SessionAdoptInput): SessionRecord {
    const session = adoptedSession(input, 'default');
    this.requireAvailable(session.id);
    if (session.forkFrom !== undefined) requireFreeTranscript(session.id, this.transcriptExists);
    this.sessions.set(session.id, session);
    this.emit({ type: 'session.created', session });
    return session;
  }

  async create(input: SessionCreateInput): Promise<SessionRecord> {
    const id = createSessionId(input.id, this.newId);
    this.requireAvailable(id, input.id === undefined ? 'launch_failed' : 'invalid_input');
    const session: SessionRecord = {
      id,
      folderId: input.folderId,
      title: input.title ?? 'Claude session',
      cwd: input.cwd,
      launchPath: input.launchPath ?? 'pty',
      permissionMode: input.permissionMode ?? 'default',
      status: 'idle',
      createdAt: new Date().toISOString(),
    };
    this.sessions.set(session.id, session);
    this.emit({ type: 'session.created', session });
    if (input.prompt) void this.sendText(session.id, input.prompt);
    return session;
  }

  async resume(id: SessionId): Promise<SessionRecord> {
    const session = this.require(id);
    if (session.status !== 'exited') throw new SessionError('already_running', `session ${id} runs`);
    const { exitCode: _previousExit, ...running } = session;
    this.sessions.set(id, running);
    if (!validAdoptionIds(id, session.forkFrom) || hasCaseAlias(id, this.sessions.keys())) throw new SessionError('launch_failed', 'invalid stored session or fork parent id');
    sessionDirectory(session.cwd, 'launch_failed');
    try {
      this.sessions.set(id, checkFork(running, this.transcriptExists));
    } catch {
      throw new SessionError('launch_failed', 'could not check session fork completion');
    }
    this.setStatus(id, 'starting');
    return this.setStatus(id, 'idle');
  }

  async close(id: SessionId): Promise<void> {
    this.require(id);
    this.sessions.delete(id);
    this.emit({ type: 'session.closed', sessionId: id });
  }

  async stop(id: SessionId): Promise<void> {
    if (this.require(id).status !== 'exited') this.exit(id, 0);
  }

  setPermissionMode(id: SessionId, permissionMode: PermissionMode): void {
    this.sessions.set(id, { ...this.require(id), permissionMode });
  }

  sendText(id: SessionId, text: string, guard?: TypingGuard): Promise<TextDelivery> {
    this.requireRunning(id);
    const reason = guard?.();
    if (reason !== undefined) return Promise.resolve({ sent: false, typed: false, reason });
    this.setStatus(id, 'busy');
    this.emit({ type: 'session.output', sessionId: id, data: `${text}\r\n` });
    this.setStatus(id, 'idle');
    return Promise.resolve({ sent: true });
  }

  write(id: SessionId, data: string): void {
    this.requireRunning(id);
    this.written.push({ id, data });
    this.emit({ type: 'session.output', sessionId: id, data });
  }

  resize(id: SessionId): void {
    this.requireRunning(id);
  }

  /** Test helper: ends the fake process. */
  exit(id: SessionId, exitCode = 0): void {
    const session = this.setStatus(id, 'exited', exitCode);
    this.emit({ type: 'session.exited', session, exitCode, signal: null });
  }

  get(id: SessionId): SessionRecord | undefined {
    return this.sessions.get(id);
  }

  list(): SessionRecord[] {
    return [...this.sessions.values()];
  }

  subscribe(listener: (event: SessionEvent) => void): Unsubscribe {
    return this.events.onAny(listener);
  }

  private setStatus(id: SessionId, status: SessionStatus, exitCode?: number): SessionRecord {
    const previous = this.require(id);
    let info = previous;
    if (status === 'idle' || status === 'exited') {
      try {
        if (previous.forkFrom !== undefined && !hasCaseAlias(id, this.sessions.keys())) info = checkFork(previous, this.transcriptExists);
      } catch {
        console.error('could not check session fork completion');
      }
    }
    const session: SessionRecord = { ...info, status, ...(exitCode === undefined ? {} : { exitCode }) };
    this.sessions.set(id, session);
    if (status !== previous.status) this.emit({ type: 'session.status_changed', session, previous: previous.status });
    return session;
  }

  private requireAvailable(id: SessionId, code: 'invalid_input' | 'launch_failed' = 'invalid_input'): void {
    if (this.sessions.has(id) || hasCaseAlias(id, this.sessions.keys())) throw new SessionError(code, `session id ${id} is in use`);
  }

  private require(id: SessionId): SessionRecord {
    const session = this.sessions.get(id);
    if (!session) throw new SessionError('not_found', `no session ${id}`);
    return session;
  }

  private requireRunning(id: SessionId): void {
    if (this.require(id).status === 'exited') throw new SessionError('not_running', `session ${id} has exited`);
  }

  private emit(event: SessionEvent): void {
    this.events.emit(publicSessionEvent(event));
  }
}
