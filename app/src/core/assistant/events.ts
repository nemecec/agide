import type { AppEvent } from '../events';
import type { AssistantRegistry } from './registry';
import type { TreeService, NodeId } from '../tree/types';
import type { SessionService, SessionId, TextDelivery } from '../session/types';
import type { InboxService } from '../inbox/types';
import type { NoticeDelivery, NoticeDeliveryKind } from '../inbox/delivery/types';
import type { TokenUsage } from '../agents/types';
import type { TaskStartFacts } from '../tasks/types';
import type { ProposalKind } from '../proposals/types';
import type { Timers } from '../inbox/ViewTracker';
import type { AssistantSettings, AssistantFact, AssistantDigest, JanitorSubject, KnownRef } from './types';
import { AssistantSpend } from './auditStore';
import { SURFACE_CLAUDE_SESSION } from '../surfaces/types';
export const WAKE_LINE = 'Events wait for the assistant. Read them with assistant_events.';
export const WAKE_NOTICE_ID = 'assistant-events';
const FACTS_MAX = 200;
const FACT_AGE_MS = 24 * 3_600_000;
const WAITING_AGE_MS = 10 * 60_000;
const CHECK_MS = 60_000;
const DIGEST_FOLDERS_MAX = 200;
const DECIDED = ['performed', 'rejected', 'expired', 'skipped', 'failed'] as const;

export const ASSISTANT_EVENT_TYPES = [
  'session.created', 'session.exited', 'session.status_changed', 'session.hook', 'tasks.started',
  'swarm.changed', 'review.changed', 'proposal.changed', 'reader.done',
] as const satisfies readonly AppEvent['type'][];
type HeardEvent = Extract<AppEvent, { type: (typeof ASSISTANT_EVENT_TYPES)[number] }>;

export interface AssistantEventsDeps {
  readonly registry: Pick<AssistantRegistry, 'current' | 'isAssistantSession' | 'folderIds'>;
  readonly tree: Pick<TreeService, 'list'>;
  readonly sessions: Pick<SessionService, 'get' | 'list'>;
  readonly inbox: Pick<InboxService, 'list' | 'post'>;
  readonly delivery: Pick<NoticeDelivery, 'enqueue' | 'cancel'>;
  readonly spend: AssistantSpend;
  settings(): AssistantSettings;
  /** The totals of the usage engine, which only grow while the session runs. */
  totals(id: SessionId): { readonly tokens: TokenUsage; readonly costUsd?: number } | undefined;
  task(folderId: NodeId): Pick<TaskStartFacts, 'startedBy'> | undefined;
  startedByAssistant(sessionId: SessionId): boolean;
  swarmOfAssistant(swarmId: string): boolean;
  knownRef(ref: string): KnownRef;
  /** Ids and kinds only: a proposal's preview holds texts of readers. */
  pendingProposals(): readonly { readonly proposalId: string; readonly kind: ProposalKind }[];
  cleanupCard(proposalId: string): { readonly subject: JanitorSubject; readonly matches: number } | undefined;
  inputSincePrompt(id: SessionId): boolean;
  /** The estimate can have crossed its limit; the lifecycle tells the status again. */
  statusChanged(): void;
  now(): Date;
  readonly timers: Timers;
  log(message: string, error?: unknown): void;
}

const two = (value: number): string => String(value).padStart(2, '0');
/** The local day, `YYYY-MM-DD`. */
export const dayOf = (at: Date): string => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
/** From `from` up to `to`. A `from` that is not the earlier one crosses midnight, so two equal times cover the whole day. */
export function isQuiet(quiet: AssistantSettings['wake']['quiet'], at: Date): boolean {
  if (quiet === undefined) return false;
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  return quiet.from < quiet.to ? time >= quiet.from && time < quiet.to : time >= quiet.from || time < quiet.to;
}

interface Entry {
  readonly fact: AssistantFact;
  readonly time: number;
  /** It follows from a call of the assistant, so it causes no wake. */
  readonly own: boolean;
  announced: boolean;
}
export class AssistantEvents {
  private session: SessionId | undefined;
  private unread: Entry[] = [];
  private truncated = false;
  private readonly last = new Map<string, string>();
  private readonly waiting = new Set<string>();
  private timer: unknown;
  private lastWake: number | undefined;
  private booked = '';
  private inWakeTurn = false;
  /** The last turn of this process ended with its `Stop`, or the process had no turn yet. */
  private turnEnded = true;
  private firstCheck = false;
  /** The hook of the last booked line's prompt came; the hooks then say how its turn ended. */
  private lineTaken = false;
  /** The booked wake line is being typed. */
  private onItsWay = false;
  /** Figures of the estimate whose write failed, by session; the next check writes them. */
  private readonly unstored = new Map<SessionId, { readonly day: string; readonly costUsd: number | undefined }>();
  constructor(private readonly deps: AssistantEventsDeps) {}
  private begin(id: SessionId): void {
    const at = this.deps.spend.lastWake();
    this.end();
    this.session = id;
    this.lastWake = at === undefined ? undefined : Date.parse(at);
    for (const row of this.deps.pendingProposals()) this.last.set(`proposal:${row.proposalId}`, 'pending');
    this.arm();
  }
  end(): void {
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    if (this.session !== undefined) this.deps.delivery.cancel(WAKE_NOTICE_ID);
    this.timer = undefined;
    this.session = undefined;
    this.unread = []; this.truncated = false; this.last.clear(); this.waiting.clear();
    this.firstCheck = false;
    this.booked = ''; this.inWakeTurn = false; this.turnEnded = true; this.onItsWay = false;
  }
  ended(id: SessionId): void {
    if (id !== this.session) return;
    try { this.book(id, this.deps.now()); } finally { this.end(); this.deps.statusChanged(); }
  }
  private arm(): void {
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined;
      this.firstCheck = true;
      try { this.check(); } catch (error) { this.deps.log('Cannot check assistant events', error); }
      if (this.session !== undefined) this.arm();
    }, CHECK_MS);
  }
  onEvent(event: HeardEvent): void {
    if (event.type === 'session.created') {
      if (event.session.id === this.deps.registry.current) this.begin(event.session.id);
      return;
    }
    const id = this.session;
    if (id === undefined) return;
    const at = this.deps.now().toISOString();
    switch (event.type) {
      case 'session.status_changed':
        if (event.session.id === id && event.session.status === 'idle') this.check();
        break;
      case 'session.hook':
        if (event.sessionId === id) this.hooked(event.hookEvent, event.payload);
        break;
      case 'session.exited': {
        if (this.deps.registry.isAssistantSession(event.session.id)) break;
        const leaf = this.deps.tree.list().find(node => node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === event.session.id);
        this.add({ kind: 'session_ended', at, sessionId: event.session.id, exitCode: event.exitCode, leafId: leaf?.id ?? null });
        break;
      }
      case 'tasks.started': {
        const record = event.record;
        const own = this.deps.startedByAssistant(record.sessionId);
        this.add({ kind: 'task_started', at, folderId: record.folderId, sourceKind: record.sourceKind,
          ...(record.sourceKind === 'prompt' ? {} : { ref: this.deps.knownRef(record.sourceRef) }),
          startedBy: own ? 'assistant' : (this.deps.task(record.folderId)?.startedBy ?? 'agent') }, own);
        break;
      }
      case 'swarm.changed': {
        const key = `swarm:${event.swarmId}`;
        const previous = this.last.get(key);
        if (previous === event.state) break;
        this.last.set(key, event.state);
        this.add({ kind: 'swarm_changed', at, swarmId: event.swarmId, state: event.state }, previous === undefined && event.state === 'running' && this.deps.swarmOfAssistant(event.swarmId));
        break;
      }
      case 'review.changed': {
        const key = `review:${event.changesetId}`;
        const previous = this.last.get(key);
        this.last.set(key, event.state);
        if (event.state === 'awaiting_human' && previous !== event.state) this.add({ kind: 'review_ready', at, changesetId: event.changesetId, swarmId: event.swarmId });
        break;
      }
      case 'proposal.changed': {
        const key = `proposal:${event.proposalId}`;
        if (this.last.get(key) === event.state) break;
        this.last.set(key, event.state);
        if (event.origin === 'assistant' && DECIDED.some(state => state === event.state)) this.add({ kind: 'proposal_decided', at, proposalId: event.proposalId, state: event.state as typeof DECIDED[number] }, true);
        if (event.kind === 'cleanup' && event.state === 'pending') {
          const card = this.deps.cleanupCard(event.proposalId);
          if (card !== undefined) this.add({ kind: 'janitor_card', at, proposalId: event.proposalId, subject: card.subject, matches: card.matches });
        }
        break;
      }
      case 'reader.done': this.add({ kind: 'reader_done', at, runId: event.runId, state: event.state }, true); break;
    }
  }
  private add(fact: AssistantFact, own = false): void {
    this.unread.push({ fact, own, announced: false, time: this.deps.now().getTime() });
    this.check();
  }
  private trim(now: Date): void {
    const kept = this.unread.filter(entry => now.getTime() - entry.time < FACT_AGE_MS).slice(-FACTS_MAX);
    if (kept.length < this.unread.length) this.truncated = true;
    this.unread = kept;
  }
  private addWaiting(now: Date): void {
    for (const item of this.deps.inbox.list({ states: ['new', 'seen'], kinds: ['approval', 'input'] })) {
      if (item.sessionId === undefined || this.deps.registry.isAssistantSession(item.sessionId) || now.getTime() - Date.parse(item.createdAt) < WAITING_AGE_MS) continue;
      if (this.waiting.has(item.id)) continue;
      if (item.kind !== 'approval' && item.kind !== 'input') continue;
      this.waiting.add(item.id);
      this.unread.push({ fact: { kind: 'session_waiting', at: now.toISOString(), itemId: item.id, itemKind: item.kind, sessionId: item.sessionId }, time: now.getTime(), own: false, announced: false });
    }
  }
  wakeTurn(): boolean { return this.inWakeTurn; }
  overBudget(now = this.deps.now()): boolean { return this.deps.spend.today(dayOf(now)).costUsd > this.deps.settings().dailyUsd; }
  today(): ReturnType<AssistantSpend['today']> { return this.deps.spend.today(dayOf(this.deps.now())); }
  private tellBudget(day: string): void {
    this.deps.inbox.post({ folderId: null, kind: 'status', source: 'app', origin: 'assistant:budget', message: 'The assistant reached its daily estimate', details: 'Events start no turn of the assistant, and no reader starts, until tomorrow or until you raise the estimate in Profile settings. You can still ask the assistant.', textAuthor: 'app', dedupeKey: `assistant-budget-${day}` });
  }
  read(): { facts: readonly AssistantFact[]; truncated: boolean } {
    this.trim(this.deps.now());
    const result = { facts: this.unread.map(entry => entry.fact), truncated: this.truncated };
    this.unread = []; this.truncated = false;
    this.deps.delivery.cancel(WAKE_NOTICE_ID);
    return result;
  }
  digest(): AssistantDigest {
    const nodes = this.deps.tree.list();
    const excluded = new Set(this.deps.registry.folderIds());
    const sessions: Partial<Record<import('../session/types').SessionStatus, number>> = {};
    const openItems: Partial<Record<import('../inbox/types').ItemKind, number>> = {};
    const counts = new Map<NodeId, { folderId: NodeId; sessions: number; openItems: number }>();
    const folder = (id: NodeId) => { let row = counts.get(id); if (!row) { row = { folderId: id, sessions: 0, openItems: 0 }; counts.set(id, row); } return row; };
    for (const session of this.deps.sessions.list()) {
      if (this.deps.registry.isAssistantSession(session.id)) continue;
      sessions[session.status] = (sessions[session.status] ?? 0) + 1;
      const leaf = nodes.find(node => node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === session.id);
      if (leaf?.parentId != null) folder(leaf.parentId).sessions++;
    }
    for (const item of this.deps.inbox.list()) {
      if (item.state === 'done' || (item.folderId !== null && excluded.has(item.folderId)) || (item.sessionId !== undefined && this.deps.registry.isAssistantSession(item.sessionId))) continue;
      openItems[item.kind] = (openItems[item.kind] ?? 0) + 1;
      if (item.folderId !== null) folder(item.folderId).openItems++;
    }
    const folders = nodes.flatMap(node => node.kind === 'folder' && !excluded.has(node.id) && counts.has(node.id) ? [counts.get(node.id)!] : []);
    const pendingProposals = { cleanup: 0, rule: 0, suggestion: 0 };
    for (const row of this.deps.pendingProposals()) pendingProposals[row.kind]++;
    return { folders: folders.slice(0, DIGEST_FOLDERS_MAX), truncated: folders.length > DIGEST_FOLDERS_MAX, sessions, openItems, pendingProposals };
  }
  private hooked(hookEvent: string, payload: unknown): void {
    if (hookEvent === 'Stop' || hookEvent === 'StopFailure') this.turnEnded = hookEvent === 'Stop';
    if (hookEvent === 'SessionStart' && typeof payload === 'object' && payload !== null && (payload as { source?: unknown }).source === 'clear') this.turnEnded = false;
    if (hookEvent !== 'UserPromptSubmit') return;
    this.turnEnded = false;
    const prompt = typeof payload === 'object' && payload !== null ? (payload as { prompt?: unknown }).prompt : undefined;
    const line = typeof prompt === 'string' && prompt.trim() === WAKE_LINE;
    this.inWakeTurn = line || typeof prompt !== 'string';
    if (line) this.lineTaken = true;
  }
  check(): void {
    const id = this.session;
    if (id === undefined) return;
    if (this.deps.sessions.get(id) === undefined) return this.end();
    const now = this.deps.now();
    this.book(id, now);
    this.addWaiting(now);
    this.trim(now);
    this.deps.statusChanged();
    if (!this.due(now)) return;
    this.deps.delivery.enqueue({
      recordId: WAKE_NOTICE_ID, source: 'assistant', sessionId: id, noticeLine: WAKE_LINE, contextLine: WAKE_LINE,
      guard: () => this.refusal(id), reserve: () => this.reserve(id), onDelivered: (how) => this.delivered(id, how),
    });
  }
  /** Whether a wake line has a reason, apart from the interval and the wakes of the day. */
  private wanted(now: Date): boolean {
    if (this.session === undefined || this.unstored.size > 0) return false;
    const { wake } = this.deps.settings();
    const chosen: readonly string[] = wake.facts;
    if (!this.unread.some((entry) => !entry.announced && !entry.own && chosen.includes(entry.fact.kind))) return false;
    return !isQuiet(wake.quiet, now) && !this.overBudget(now);
  }

  private due(now: Date): boolean {
    if (!this.wanted(now)) return false;
    const { wake } = this.deps.settings();
    const time = now.getTime();
    // A future wake starts its interval at the present moment.
    if (this.lastWake !== undefined && this.lastWake > time) this.lastWake = time;
    if (this.lastWake !== undefined && time - this.lastWake < wake.minutes * 60_000) return false;
    return this.deps.spend.today(dayOf(now)).wakes < wake.perDay;
  }

  /** Why the wake line may not go in now. The rule for typed text (idle, no dialog, no subagent) is asked by the delivery itself. */
  private refusal(id: SessionId): string | undefined {
    if (!this.firstCheck) return 'the first minute check of the assistant has not run';
    const now = this.deps.now();
    // The booking of a line on its way counts against the limits, so that line is asked for its reason alone.
    if (this.session !== id || !(this.onItsWay ? this.wanted(now) : this.due(now))) return 'no wake of the assistant is due';
    if (!this.turnEnded) return 'the last turn of the assistant did not end in the ordinary way';
    if (this.deps.inputSincePrompt(id)) return 'the prompt of the assistant can hold input of the user';
    return undefined;
  }
  private reserve(id: SessionId): ((delivery: TextDelivery) => void) | undefined {
    const now = this.deps.now();
    const day = dayOf(now);
    const before = this.lastWake;
    if (!this.stores(() => this.deps.spend.woke(day, id, now.toISOString()))) return undefined;
    this.lastWake = now.getTime();
    this.onItsWay = true;
    this.lineTaken = false;
    return ({ sent }) => {
      if (this.session === id) this.onItsWay = false;
      if (sent) {
        if (this.session === id && !this.lineTaken) this.turnEnded = false;
        return;
      }
      const earlier = before === undefined ? null : new Date(before).toISOString();
      if (this.stores(() => this.deps.spend.takeBack(day, id, earlier))) this.lastWake = before;
    };
  }

  private stores(write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      this.deps.log('Cannot write the estimate and the wakes of the assistant, and events start no turn without them', error);
      return false;
    }
  }
  private delivered(id: SessionId, how: NoticeDeliveryKind): void {
    if (id !== this.session || how === 'failed') return;
    for (const entry of this.unread) entry.announced = true;
  }
  private book(id: SessionId, now: Date): void {
    const day = dayOf(now);
    const above = this.overBudget(now);
    const totals = this.deps.totals(id);
    if (totals !== undefined && (totals.costUsd !== undefined || Object.values(totals.tokens).some((count) => count > 0))) {
      const figure = `${day} ${totals.costUsd}`;
      if (figure !== this.booked) this.unstored.set(id, { day, costUsd: totals.costUsd });
      this.booked = figure;
    }
    for (const [session, spent] of this.unstored) {
      if (this.stores(() => this.deps.spend.book(spent.day, session, spent.costUsd))) this.unstored.delete(session);
    }
    if (!above && this.overBudget(now)) this.tellBudget(day);
  }
}
