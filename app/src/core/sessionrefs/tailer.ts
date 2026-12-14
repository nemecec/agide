import { ScanTurns, nextScanTurn } from './tailerTurns';
export { REF_SCAN_TURN_BYTES } from './tailerTurns';
import type { SessionInfo, SessionService } from '../session/types';
import type { ScanTranscriptResult } from './scanTranscriptForRefs';

export interface RefScanContext {
  anchor?: string | undefined;
  startedByTask: boolean;
  importCopy?: boolean;
  jiraProjectKeys: readonly string[];
}

export type ScanRefs = (sessionId: string, path: string, context: RefScanContext, signal: AbortSignal, pause: () => Promise<void>) => Promise<ScanTranscriptResult | void>;

/** How long a catch-up waits for the scan of a session before it lets the caller go on. */
export const CATCH_UP_MS = 3000;

interface TailerDeps {
  sessions: Pick<SessionService, 'subscribe' | 'list' | 'get'>;
  beginTick?(): void;
  nextTurn?: () => Promise<void>;
  pathOf(session: SessionInfo, pending: boolean): string | undefined;
  contextOf(id: string): RefScanContext;
  scan: ScanRefs;
  deleteSession(id: string): void;
  exitQueued?(id: string): void;
  exitFinished?(id: string): void;
  every(tick: () => void): () => void;
}

interface PendingScan {
  controller: AbortController;
  work: ReturnType<ScanRefs>;
}

export class SessionRefsTailer {
  private readonly pending = new Map<string, PendingScan>();
  private readonly unsubscribe: () => void;
  private readonly stopTimer: () => void;
  private readonly exiting = new Map<string, Promise<void>>();
  private closed = false;
  private readonly turns: ScanTurns;

  constructor(private readonly deps: TailerDeps) {
    this.turns = new ScanTurns(deps.nextTurn ?? nextScanTurn);
    this.unsubscribe = deps.sessions.subscribe(event => {
      if (event.type === 'session.exited') {
        const id = event.session.id;
        const final = this.tail(event.session).finally(() => {
          if (this.exiting.get(id) !== final) return;
          this.exiting.delete(id);
          deps.exitFinished?.(id);
        });
        this.exiting.set(id, final);
        deps.exitQueued?.(id);
      }
      if (event.type === 'session.closed') {
        this.pending.get(event.sessionId)?.controller.abort();
        deps.deleteSession(event.sessionId);
      }
    });
    this.stopTimer = deps.every(() => {
      deps.beginTick?.();
      for (const session of deps.sessions.list()) {
        if (session.status !== 'exited' && !this.pending.has(session.id)) void this.tail(session);
      }
    });
  }

  private async tail(session: SessionInfo): Promise<void> {
    try {
      const path = this.deps.pathOf(session, this.pending.has(session.id));
      if (path !== undefined) await this.scanTranscript(session.id, path, this.deps.contextOf(session.id));
    } catch {
      console.warn('Session reference scan failed.');
    }
  }

  /**
   * Reads the transcript of a session up to its end at the time of the call. The read waits behind the scan of the session that runs and returns when it
   * ended, or after `ms` when it does not. It reads nothing for a session without a transcript and never fails.
   */
  async catchUp(id: string, ms = CATCH_UP_MS): Promise<void> {
    const session = this.deps.sessions.get(id);
    if (!session || this.closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
    try { await Promise.race([this.tail(session), late]); } finally { clearTimeout(timer); }
  }

  scanTranscript(id: string, path: string, context: RefScanContext): ReturnType<ScanRefs> {
    if (this.closed || !this.deps.sessions.get(id)) return Promise.resolve({ status: 'aborted' });
    const previous = this.pending.get(id);
    const controller = previous && !previous.controller.signal.aborted ? previous.controller : new AbortController();
    const ready = previous?.work.catch(() => {}) ?? Promise.resolve();
    const work = ready.then(async () => {
      const slot = this.turns.take();
      if (slot) await slot;
      if (controller.signal.aborted) return { status: 'aborted' } as const;
      const pause = () => Promise.resolve(this.turns.take());
      return this.deps.scan(id, path, context, controller.signal, pause);
    }).finally(() => {
      if (this.pending.get(id)?.work === work) this.pending.delete(id);
    });
    this.pending.set(id, { controller, work });
    return work;
  }

  scanning(id: string): boolean {
    return this.pending.has(id);
  }

  async idle(): Promise<void> {
    await Promise.allSettled([...this.exiting.values(), ...Array.from(this.pending.values(), entry => entry.work)]);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.stopTimer();
    this.unsubscribe();
    for (const entry of this.pending.values()) entry.controller.abort();
    this.turns.close();
    await this.idle();
  }
}
