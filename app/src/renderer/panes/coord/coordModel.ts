import type { AppHolderLabel, HolderView, Lease, LeaseEndReason, MessageAddress, ResourceDefinition, ResourceView } from '../../../core/coord/types';
import { ELSEWHERE_HOLDER, LEASES_HELD_PER_SESSION, OUTSIDE_SCOPE_HOLDER } from '../../../core/coord/types';
import { DEFAULT_COORD_SETTINGS, type CoordSettings } from '../../../core/coord/settings';
import { plainText, shorten } from '../review/plainText';

/**
 * The words and figures of the Resources pane, the lease chip and the settings section (0050 section 5.11), as pure functions.
 * Everything an agent wrote (session titles, reasons, subjects, bodies) passes `plainText` before it is shown.
 */

/**
 * A queued request as the pane shows it. The contract's `ResourceView` has the queue length only; the pane reads this list from
 * `queue` when the handler of `resource_list` gives it to the user, and shows the length alone when it does not.
 */
export interface QueueEntryView {
  readonly leaseId: string;
  /** 1 is the head. */
  readonly position: number;
  readonly holderKind: 'session' | 'app' | 'user';
  readonly sessionId?: string;
  readonly title?: string;
  readonly label?: AppHolderLabel;
  readonly reason: string;
  readonly amount: number;
  readonly requestedAt: string;
}

/** A resource view of the user's `resource_list`, with the queue when the handler gives it. */
export type PaneResourceView = ResourceView & { readonly queue?: readonly QueueEntryView[] };

const MIB_PER_GIB = 1024;

/** An amount in its unit: MiB below a GiB, GiB with one decimal above; a count as a number; an exclusive part as "1". */
export function formatAmount(value: number, unit: ResourceDefinition['unit']): string {
  if (unit !== 'MiB') return String(Math.round(value));
  if (Math.abs(value) < MIB_PER_GIB) return `${Math.round(value)} MiB`;
  return `${(value / MIB_PER_GIB).toFixed(1)} GiB`;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago a time was, in the largest whole unit; a time in the future reads as "just now". */
export function formatAge(at: string, now: number): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms)) return 'at an unknown time';
  if (ms < 5 * SECOND) return 'just now';
  if (ms < MINUTE) return `${Math.floor(ms / SECOND)} s ago`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  return `${Math.floor(ms / DAY)} d ago`;
}

/** How long until a time, rounded up to whole minutes; a time that has passed reads as "now". */
export function formatUntil(at: string, now: number): string {
  const ms = Date.parse(at) - now;
  if (!Number.isFinite(ms)) return 'at an unknown time';
  if (ms <= 0) return 'now';
  const minutes = Math.ceil(ms / MINUTE);
  if (minutes < 60) return `in ${minutes} min`;
  return minutes % 60 === 0 ? `in ${minutes / 60} h` : `in ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A clock time for a table, in the user's locale. */
export function formatTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Agent text made safe to read and cut to `limit` characters; `full` is the whole escaped text for a tooltip or a detail. */
export function agentText(text: string | undefined, limit: number): { readonly shown: string; readonly full: string; readonly cut: boolean } {
  const full = plainText(text ?? '');
  const short = shorten(full, limit);
  return { shown: short.text, full, cut: short.cut };
}

export const KIND_WORDS: Readonly<Record<ResourceDefinition['kind'], string>> = { exclusive: 'Exclusive', counted: 'Counted' };

export const APP_LABEL_WORDS: Readonly<Record<AppHolderLabel, string>> = { 'review-check': 'Review check', 'swarm-start': 'Swarm start', 'task-start': 'Task start' };

export const END_REASON_WORDS: Readonly<Record<LeaseEndReason, string>> = {
  released: 'Released',
  session_ended: 'Session ended',
  max_hold: 'Hold ended',
  idle: 'Released for idleness',
  user: 'Ended by you',
  claim_lapsed: 'Not taken in time',
  resource_removed: 'Resource removed',
  app_stopped: 'App stopped',
  holder_lost: 'Holder lost',
};

/** The name of a holder or a waiter: the session's title as data, "You", the app's run, or the words for a session out of scope. */
export function holderName(holder: Pick<HolderView, 'holderKind' | 'inScope' | 'title' | 'label'> | QueueEntryView): string {
  if ('inScope' in holder && !holder.inScope) return OUTSIDE_SCOPE_HOLDER;
  if (holder.holderKind === 'user') return 'You';
  if (holder.holderKind === 'app') return holder.label === undefined ? 'Agide' : APP_LABEL_WORDS[holder.label];
  const title = plainText(holder.title ?? '').trim();
  return title === '' ? 'A session' : title;
}

/** The name of a lease's holder in the history, from the session titles the tree knows. */
export function leaseHolderName(lease: Lease, titleOf: (sessionId: string) => string | undefined): string {
  const holder = lease.holder;
  if (holder.kind === 'user') return 'You';
  if (holder.kind === 'app') return APP_LABEL_WORDS[holder.label];
  const title = plainText(titleOf(holder.sessionId) ?? '').trim();
  return title === '' ? 'A session that is gone' : title;
}

/** Who a message went to, in words: a session by its title, a swarm with its narrowing, or the sender of an earlier message. */
export function addressText(to: MessageAddress, titleOf: (sessionId: string) => string | undefined): string {
  if ('session' in to) {
    const title = plainText(titleOf(to.session) ?? '').trim();
    return title === '' ? 'A session that is gone' : title;
  }
  if ('swarm' in to) {
    const narrowed = to.agent !== undefined ? `, agent ${plainText(to.agent)}` : to.role !== undefined ? `, the ${to.role}s` : '';
    return `Swarm ${plainText(to.swarm)}${narrowed}`;
  }
  return 'Reply to the sender';
}

export type MeterLevel = 'ok' | 'warning' | 'danger';

/** The parts of a resource's meter as fractions of its frame, the words that say the same, and a level that does not rest on colour. */
export interface ResourceMeter {
  /** Used by the holders (reported) or measured as used (Docker), solid. */
  readonly used: number;
  /** Reserved and not yet used, an outline. */
  readonly reserved: number;
  /** The floor that nobody may take, a hatched part at the end with a tick where it starts. */
  readonly floor: number;
  readonly level: MeterLevel;
  /** False when a bar would say nothing true: no figure yet, or a count without a known limit. The words still show. */
  readonly bar: boolean;
  /** The figure is older than a few readings: the measurer has stopped or cannot read. The words say so too. */
  readonly stale: boolean;
  readonly label: string;
}

/** The readings of the measured resources a figure may miss before the meter calls it out of date. */
const STALE_READINGS = 3;
/** The least age of a stale figure; the pane reads the list again about twice a minute, so a younger figure may just not be read yet. */
const STALE_MIN_MS = 2 * 60 * 1000;

/** How often the measurers read, from the coordination settings; the defaults while the settings are not read. */
export type MeterPolls = Pick<CoordSettings, 'diskPollSeconds' | 'dockerPollSeconds'>;

/** The meter of a measured resource without a figure: the measurer drops the figure when a reading fails. */
const NO_FIGURE: ResourceMeter = { used: 0, reserved: 0, floor: 0, level: 'ok', bar: false, stale: false, label: 'No figure: the last reading failed, or none was taken yet.' };

const clamp = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

function levelOf(available: number | undefined, frame: number): MeterLevel {
  if (available === undefined) return 'ok';
  if (available <= 0) return 'danger';
  return frame > 0 && available / frame < 0.1 ? 'warning' : 'ok';
}

const LEVEL_WORDS: Readonly<Record<MeterLevel, string>> = { ok: '', warning: ', almost full', danger: ', full' };

/**
 * The meter of a counted resource (0037 section 10's form: reserved, used and floor parts, with a text label). A measured disk
 * spans its free space and what the holders reported as used; Docker's disk spans its limit with the measured use; a fixed
 * capacity spans the capacity. A count of started agents without a known limit and a measured resource without a figure have
 * words and no bar. Undefined for an exclusive resource, which has no meter.
 */
export function resourceMeter(view: ResourceView, now: number, polls: MeterPolls = DEFAULT_COORD_SETTINGS): ResourceMeter | undefined {
  const { definition, figure } = view;
  if (definition.kind !== 'counted') return undefined;
  const unit = definition.unit;
  const amount = (value: number): string => formatAmount(value, unit);
  const reported = view.holders.reduce((sum, holder) => sum + (holder.reportedUse ?? 0), 0);
  const pollSeconds = definition.measure.source === 'disk' ? polls.diskPollSeconds : definition.measure.source === 'docker-disk' ? polls.dockerPollSeconds : undefined;
  const stale = figure !== undefined && pollSeconds !== undefined && now - Date.parse(figure.at) > Math.max(STALE_READINGS * pollSeconds * 1000, STALE_MIN_MS);
  const age = figure === undefined ? '' : `, measured ${formatAge(figure.at, now)}${stale ? ', may be out of date' : ''}`;
  const reservedTotal = view.reserved + view.elsewhere.reserved;
  const measure = definition.measure;
  if (measure.source === 'disk') {
    if (figure === undefined) return NO_FIGURE;
    const frame = figure.value + reported;
    const level = levelOf(view.available, frame);
    const label = `${amount(view.available ?? 0)} available of ${amount(figure.value)} free, ${amount(reservedTotal)} reserved, floor ${amount(measure.floorMiB)}${reported > 0 ? `, ${amount(reported)} used by holders` : ''}${age}${LEVEL_WORDS[level]}`;
    return { used: clamp(reported / frame), reserved: clamp(reservedTotal / frame), floor: clamp(measure.floorMiB / frame), level, bar: true, stale, label };
  }
  if (measure.source === 'docker-disk') {
    if (figure === undefined) return NO_FIGURE;
    const frame = measure.limitMiB;
    const level = levelOf(view.available, frame);
    const label = `${amount(figure.value)} used of ${amount(frame)}, ${amount(reservedTotal)} reserved, ${amount(view.available ?? 0)} available${age}${LEVEL_WORDS[level]}`;
    return { used: clamp(figure.value / frame), reserved: clamp(reservedTotal / frame), floor: 0, level, bar: true, stale, label };
  }
  if (measure.source === 'app-started') {
    const live = figure?.value ?? 0;
    const frame = live + (view.available ?? 0);
    const level = levelOf(view.available, frame);
    const label = `${live} running${view.available === undefined ? '' : `, ${view.available} more may start`}${age}${LEVEL_WORDS[level]}`;
    return { used: clamp(frame > 0 ? live / frame : 0), reserved: 0, floor: 0, level, bar: view.available !== undefined, stale, label };
  }
  const capacity = definition.capacity ?? 0;
  const level = levelOf(view.available, capacity);
  const label = `${amount(reservedTotal)} of ${amount(capacity)} reserved, ${amount(view.available ?? Math.max(0, capacity - reservedTotal))} available${LEVEL_WORDS[level]}`;
  return { used: 0, reserved: clamp(capacity > 0 ? reservedTotal / capacity : 0), floor: 0, level, bar: true, stale, label };
}

/** What an exclusive resource's row says in place of a meter. */
export function exclusiveState(view: ResourceView): string {
  if (view.elsewhere.held) return ELSEWHERE_HOLDER;
  if (view.holders.some((holder) => holder.state === 'held')) return 'Held';
  if (view.holders.length > 0) return 'Offered';
  return 'Free';
}

/** The resources in the order of their rank, the id breaking ties, so the pane, the chip and the settings agree. */
export function sortResources<T extends { readonly definition: Pick<ResourceDefinition, 'rank' | 'id'> }>(views: readonly T[]): T[] {
  return [...views].sort((a, b) => a.definition.rank - b.definition.rank || a.definition.id.localeCompare(b.definition.id));
}

/** The queue of a resource by position. */
export function sortQueue(queue: readonly QueueEntryView[] | undefined): QueueEntryView[] {
  return [...(queue ?? [])].sort((a, b) => a.position - b.position);
}

/** The holders, oldest first. */
export function sortHolders(holders: readonly HolderView[]): HolderView[] {
  return [...holders].sort((a, b) => a.since.localeCompare(b.since));
}

/** The leases of the history, the latest end first. */
export function sortHistory(leases: readonly Lease[]): Lease[] {
  return [...leases].sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''));
}

/** What the chip of a session leaf says (0050 section 5.11): how many leases it holds or is offered, whether it waits, and on what. */
export interface LeaseChipState {
  readonly holds: number;
  readonly waits: boolean;
  readonly label: string;
  readonly titles: readonly string[];
}

/** The chip's state for one session from the user's resource list; undefined when the session holds and waits for nothing. */
export function leaseChipState(views: readonly PaneResourceView[], sessionId: string): LeaseChipState | undefined {
  const held = new Set<string>();
  const heldTitles: string[] = [];
  const waitTitles: string[] = [];
  for (const view of sortResources(views)) {
    const title = plainText(view.definition.title);
    for (const holder of view.holders) {
      if (holder.sessionId !== sessionId) continue;
      held.add(holder.leaseId ?? `${view.definition.id}:${holder.since}`);
      if (!heldTitles.includes(title)) heldTitles.push(title);
    }
    if ((view.queue ?? []).some((entry) => entry.sessionId === sessionId) && !waitTitles.includes(title)) waitTitles.push(title);
  }
  if (held.size === 0 && waitTitles.length === 0) return undefined;
  const parts = [held.size > 0 ? `Holds ${heldTitles.join(', ')}` : '', waitTitles.length > 0 ? `Waits for ${waitTitles.join(', ')}` : ''].filter((part) => part !== '');
  return { holds: held.size, waits: waitTitles.length > 0, label: parts.join('; '), titles: [...heldTitles, ...waitTitles] };
}

/** Whether nobody holds, is offered or waits for a resource, so a request is granted at once. */
const isFree = (view: PaneResourceView): boolean => view.holders.length === 0 && !view.elsewhere.held && view.queueLength === 0;

/**
 * The exclusive resources the service would give the user or queue the user for now. A paused resource and one the user already
 * holds or waits for are left out. While the user waits for any resource, nothing is offered: a second request is refused. While the
 * user holds a lease, only free resources are offered (a holder does not wait), and none at the most leases a holder may have.
 */
export function holdable(views: readonly PaneResourceView[]): PaneResourceView[] {
  const own = views.flatMap((view) => view.own.filter((lease) => lease.state !== 'ended'));
  if (own.some((lease) => lease.state === 'queued')) return [];
  const held = new Set(own.map((lease) => lease.leaseId)).size;
  if (held >= LEASES_HELD_PER_SESSION) return [];
  return sortResources(views).filter((view) => view.definition.kind === 'exclusive' && !view.definition.paused && view.own.length === 0 && (held === 0 || isFree(view)));
}

/** The reason the pane gives when the user holds an exclusive resource. */
export const USER_HOLD_REASON = 'Held by the user from the Resources pane';
