import type { LaunchPath, SessionEvent, SessionId } from '../session/types';
import type { UsageEngine } from '../usage/UsageEngine';
import { SessionWatcher, outcomeOfAgentTranscript } from '../usage/SessionWatcher';
import { HookNormaliser } from './normalise/hookAdapter';
import { asRecord, str } from './normalise/payload';
import { StreamNormaliser } from './normalise/streamAdapter';
import type { AgentFact, AgentOutcome, AgentRecord, AgentStore } from './types';

export interface AgentsControllerDeps {
  /** The directories that may hold the transcripts of a session. */
  readonly transcriptRoots?: (sessionId: SessionId) => readonly string[];
  readonly store: AgentStore;
  readonly usage: UsageEngine;
  readonly now: () => number;
  /** The session's hook inbox directory on the host. */
  readonly eventsDirOf: (sessionId: SessionId) => string;
  readonly maxAppStarted: () => number;
  /** The end of an agent transcript says whether it was interrupted or failed; injected for tests. */
  readonly outcomeOf?: (path: string) => AgentOutcome;
  /** Called after an agent record ended, to copy its transcript. */
  readonly onAgentEnded?: (record: AgentRecord) => void;
  /** Called when a session's process exited and its last transcript read is done. */
  readonly onSessionExited?: (sessionId: SessionId, transcriptPath: string | undefined) => void;
  /** The launch path of a known session; a stream-json session is read through the stream adapter only. */
  readonly launchPathOf?: (sessionId: SessionId) => LaunchPath | undefined;
  /** Whether the session has a process or a launch; absent: every watched session does. */
  readonly runs?: (sessionId: SessionId) => boolean;
  readonly debug?: (message: string) => void;
}

export type AppStartedResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'cap'; readonly running: number; readonly cap: number };

/**
 * Feeds the agent store and the usage engine from the session's events (0027). PTY sessions come through the
 * hook adapter and a watcher over the status snapshot and transcripts; app-started agents come through the
 * stream-json adapter. Every fact is applied to both consumers in order.
 */
export class AgentsController {
  readonly hooks = new HookNormaliser();
  private readonly watchers = new Map<SessionId, SessionWatcher>();
  private readonly prepared = new Set<SessionId>();
  private readonly streams = new Map<SessionId, StreamNormaliser>();
  private readonly transcripts = new Map<SessionId, string>();

  constructor(private readonly deps: AgentsControllerDeps) {}

  private iso(): string {
    return new Date(this.deps.now()).toISOString();
  }

  apply(facts: readonly AgentFact[]): void {
    for (const fact of facts) {
      this.deps.store.apply(fact);
      this.deps.usage.apply(fact);
    }
  }

  /** Session events of the PTY path: launches, hooks and exits. */
  handleSession(event: SessionEvent): void {
    const launchPath = 'session' in event ? event.session.launchPath : this.deps.launchPathOf?.(event.sessionId);
    if (launchPath === 'stream-json') {
      this.handleStreamSession(event);
      return;
    }
    switch (event.type) {
      case 'session.created':
        if (event.session.status !== 'exited') this.watcher(event.session.id);
        return;
      case 'session.status_changed':
        // A resumed session starts a new process; its hook directory is new.
        if (event.previous === 'exited' && !this.prepared.delete(event.session.id)) this.restartWatcher(event.session.id);
        return;
      case 'session.hook':
        this.onHook(event.sessionId, event.hookEvent, event.payload);
        return;
      case 'session.exited':
        this.onExit(event.session.id);
        return;
      case 'session.closed':
        this.prepared.delete(event.sessionId);
        this.watchers.delete(event.sessionId);
        this.hooks.forget(event.sessionId);
        this.transcripts.delete(event.sessionId);
        this.deps.usage.forgetSession(event.sessionId);
        return;
      default:
    }
  }

  /**
   * A stream-json session's agents and usage come from its stdout through the stream adapter; its hooks and
   * transcript would count them a second time. Only the transcript path is kept, for the copy at exit.
   */
  private handleStreamSession(event: SessionEvent): void {
    switch (event.type) {
      case 'session.hook': {
        const transcript = str(asRecord(event.payload)?.['transcript_path']);
        if (transcript !== undefined) this.transcripts.set(event.sessionId, transcript);
        return;
      }
      case 'session.exited':
        this.deps.onSessionExited?.(event.session.id, this.transcripts.get(event.session.id));
        return;
      // `session.closed` comes after the session is gone, so it takes the PTY branch, which forgets the path.
      default:
    }
  }

  /** Polls the watchers of running sessions (status snapshot and appended transcript lines). */
  tick(): void {
    for (const [sessionId, watcher] of this.watchers) {
      // A launch that failed ends without an exit.
      if (this.deps.runs?.(sessionId) === false) {
        this.watchers.delete(sessionId);
        continue;
      }
      try {
        watcher.poll();
      } catch (error) {
        console.error(`agents: the usage of session ${sessionId} could not be read`, error);
      }
    }
  }

  finish(deadline: number): void {
    for (const [sessionId, watcher] of this.watchers) {
      if (performance.now() >= deadline) break;
      try { watcher.finish(deadline); } catch (error) { console.error(`agents: final read failed for ${sessionId}`, error); }
    }
  }

  transcriptOf(sessionId: SessionId): string | undefined {
    return this.transcripts.get(sessionId);
  }

  appStartedRunning(): number {
    return this.deps.store.list({ states: ['running', 'waiting'] }).filter((record) => record.origin === 'app-started').length;
  }

  /** An app-started agent is about to start; refused at the cap (0012). */
  beginAppStarted(sessionId: SessionId, details: { description?: string } = {}): AppStartedResult {
    const running = this.appStartedRunning();
    const cap = this.deps.maxAppStarted();
    if (running >= cap) return { ok: false, reason: 'cap', running, cap };
    this.trackAppStarted(sessionId, details);
    return { ok: true };
  }

  /**
   * Records an app-started agent whose slot its starter already holds, such as a swarm agent the manager let
   * through its own count. `priorCostUsd` is what earlier processes of the session reported, when the starter
   * knows it (after an app restart the usage engine does not); otherwise the engine's figure is used.
   */
  trackAppStarted(sessionId: SessionId, details: { description?: string; priorCostUsd?: number } = {}): void {
    const { priorCostUsd, ...rest } = details;
    const stream = new StreamNormaliser(sessionId, priorCostUsd ?? this.deps.usage.sessionTotals(sessionId)?.costUsd ?? 0);
    this.streams.set(sessionId, stream);
    this.apply(stream.processStarted(this.iso(), rest));
  }

  streamMessage(sessionId: SessionId, message: unknown): void {
    const stream = this.streams.get(sessionId);
    if (stream) this.apply(stream.message(message, this.iso()));
  }

  streamResponse(sessionId: SessionId, requestId: string, decision: 'allow' | 'deny'): void {
    const stream = this.streams.get(sessionId);
    if (stream) this.apply(stream.controlResponse(requestId, decision, this.iso()));
  }

  streamExited(sessionId: SessionId, options: { stopped?: boolean } = {}): void {
    const stream = this.streams.get(sessionId);
    if (!stream) return;
    this.apply(stream.exited(this.iso(), options));
    this.streams.delete(sessionId);
  }

  /** `forkOf` is the transcript of the parent when this launch makes the session as a fork. */
  prepareProcess(sessionId: SessionId, paths: readonly string[], forkOf?: string): void {
    this.watchers.delete(sessionId);
    this.watcher(sessionId, paths, forkOf);
    this.prepared.add(sessionId);
  }

  private watcher(sessionId: SessionId, paths?: readonly string[], forkOf?: string): SessionWatcher {
    let watcher = this.watchers.get(sessionId);
    if (!watcher) {
      const transcript = paths?.at(-1) ?? this.transcripts.get(sessionId);
      watcher = new SessionWatcher({ initialTranscripts: paths ?? (transcript ? [transcript] : []), forkOf, transcriptRoots: this.deps.transcriptRoots && (() => this.deps.transcriptRoots!(sessionId)), sessionId, eventsDir: this.deps.eventsDirOf(sessionId), now: this.deps.now, onFacts: (facts) => this.apply(facts) });
      this.deps.usage.beginProcess(sessionId, { savedCost: watcher.savedCost, fork: forkOf !== undefined });
      if (transcript !== undefined) {
        this.transcripts.set(sessionId, transcript);
        watcher.setTranscript(transcript);
      }
      this.watchers.set(sessionId, watcher);
    }
    return watcher;
  }

  private restartWatcher(sessionId: SessionId): void {
    this.watchers.delete(sessionId);
    this.watcher(sessionId);
  }

  private onHook(sessionId: SessionId, hookEvent: string, payload: unknown): void {
    const transcript = str(asRecord(payload)?.['transcript_path']);
    const watcher = this.watcher(sessionId);
    if (transcript !== undefined) {
      this.transcripts.set(sessionId, transcript);
      watcher.setTranscript(transcript);
    }
    const facts = this.hooks.handle(sessionId, hookEvent, payload, this.iso()).map((fact) => this.checkOutcome(fact));
    this.apply(facts);
    // A background agent can end by the report of its task alone, with no `SubagentStop`.
    const ended = facts.filter((fact) => fact.kind === 'ended');
    if (ended.length === 0) return;
    // The agent's last transcript lines carry usage the periodic read has not seen yet.
    watcher.poll();
    for (const fact of ended) this.endedRecord(fact.ref);
  }

  private checkOutcome(fact: AgentFact): AgentFact {
    if (fact.kind !== 'ended' || fact.basis !== 'derived' || fact.outcome !== 'completed' || fact.transcriptPath === undefined) return fact;
    const outcome = this.deps.outcomeOf ? this.deps.outcomeOf(fact.transcriptPath) : outcomeOfAgentTranscript(fact.transcriptPath, this.deps.transcriptRoots?.(fact.ref.sessionId));
    return outcome === 'completed' ? fact : { ...fact, outcome };
  }

  private endedRecord(ref: { sessionId: SessionId; agentKey: string }): void {
    const record = this.deps.store.get(ref);
    if (record) this.deps.onAgentEnded?.(record);
  }

  private onExit(sessionId: SessionId): void {
    this.prepared.delete(sessionId);
    const watcher = this.watcher(sessionId);
    watcher.finish();
    const facts = this.hooks.exited(sessionId, this.iso(), (agentId) => watcher.agentFinished(agentId));
    this.apply(facts);
    for (const fact of facts) if (fact.kind === 'ended') this.endedRecord(fact.ref);
    this.watchers.delete(sessionId);
    this.deps.onSessionExited?.(sessionId, this.transcripts.get(sessionId));
  }
}
