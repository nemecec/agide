import { cutAtCharacter } from '../../inbox/text';
import { InboxError, cleanLine, DETAILS_MAX, MESSAGE_MAX, type InboxItem, type InboxService, type NewItem, type Resolution } from '../../inbox/index';
import type { SwarmId } from '../../swarm/types';
import type { BaseChangedEvent, BaseChecks } from '../base/types';
import type { Baseline } from '../reports/types';
import { rungIndex } from '../rungs';
import { BLOCKING_SEVERITIES, CHANGESET_STATES, FINAL_STATES, type ChangesetRecord, type CheckRecord, type DecisionRecord, type Reason } from '../schemas';
import { BASE_ALERT_ORIGIN, BASE_NO_TESTS_ALERT_ORIGIN, REPO_ALERT_ORIGIN, REVIEW_ITEM_ORIGIN, type BaseAlertPayload, type ChangesetStore, type ReviewEvent, type ReviewItemPayload, type ReviewSwarmFacts } from '../types';

const SOURCE = 'app';

export const repositoryAlertKey = (swarmId: SwarmId): string => `review:repo:${swarmId}`;
export const baseAlertKey = (swarmId: SwarmId, baseCommit: string, policyHash: string): string => `review:base:${swarmId}:${baseCommit}:${policyHash}`;
export const baseNoTestsAlertKey = (swarmId: SwarmId, baseCommit: string, policyHash: string): string => `review:base_no_tests:${swarmId}:${baseCommit}:${policyHash}`;
export const reviewItemKey = (swarmId: SwarmId, agent: string): string => `review:${swarmId}:${agent}`;
const COMMAND_SHOWN = 70;
/** A changeset in one of these states still has its base in use; a decided one (`accepted` included, which a merge follows with a new base) does not. */
export const UNDECIDED_STATES = CHANGESET_STATES.filter((state) => state !== 'accepted' && !FINAL_STATES.includes(state));
const shownCommand = (command: string): string => (command.length > COMMAND_SHOWN ? `${cutAtCharacter(command, COMMAND_SHOWN - 1)}…` : command);
const capped = (message: string): string => {
  const line = cleanLine(message);
  return line.length > MESSAGE_MAX ? `${cutAtCharacter(line, MESSAGE_MAX - 1)}…` : line;
};
/** A text for the one line of a card; the details hold all of it when the line does not. */
const cardText = (text: string): Pick<NewItem, 'message' | 'details'> => (cleanLine(text).length > MESSAGE_MAX ? { message: text, details: cutAtCharacter(text, DETAILS_MAX) } : { message: text });

const changedText = (swarmId: SwarmId): string => `The repository of ${swarmId} changed outside the agents' worktrees: `;

/**
 * Review items in the inbox (0040 section 12). One open item per agent run: it follows the agent's newest
 * changeset, so a superseding changeset coalesces into it, and a decision resolves it. The item is a view of the
 * changeset tables, so it is rebuilt from the next event after a restart and its state is the inbox's own.
 */
export class ReviewInbox {
  /** The bases whose alert is open or was dismissed by the user, so a base that stays red does not post again, not even after a dismissal or a restart. An alert the app resolved leaves the set: the same base in use again posts again. */
  private readonly alerted = new Set<string>();
  private readonly pendingFailures = new Map<string, { swarmId: SwarmId; agent: string; error: string }>();

  /**
   * `bases` gives the verdict of each base job: the newest job of a pair that ended `green` or `red` decides, and one
   * that did not run, is running or ended cancelled leaves the alert as it is. Without it the newest stored run of the
   * base decides, a failed one as red and a passed one as green.
   */
  constructor(
    private readonly inbox: InboxService,
    private readonly store: ChangesetStore,
    private readonly facts: ReviewSwarmFacts,
    private readonly bases?: Pick<BaseChecks, 'verdict'>,
  ) {
    this.safely(() => this.rememberAlerts());
  }

  /** The open alerts and the dismissed ones are the record of the bases that were posted; one that the app resolved as superseded is not. */
  private rememberAlerts(): void {
    for (const item of this.inbox.list({ kinds: ['alert'] })) {
      if ((item.origin === BASE_ALERT_ORIGIN || item.origin === BASE_NO_TESTS_ALERT_ORIGIN) && item.dedupeKey !== undefined && !(item.state === 'done' && item.resolution === 'superseded')) this.alerted.add(item.dedupeKey);
    }
  }

  /** Listener for `ReviewManager.subscribe`. */
  onEvent = (event: ReviewEvent): void => {
    if (event.type === 'review.base_changed') {
      this.safely(() => this.watchPair(event));
      return;
    }
    if (event.type !== 'review.changed') return;
    this.safely(() => this.watchBase(event.changesetId));
    this.safely(() => this.follow(event.changesetId));
  };

  /**
   * One alert for each swarm, base commit and policy whose check is red, and no alert for each changeset. Bases are per
   * agent, since a merge gives an agent's next changesets its own checkpoint as the base: a green base result ends the
   * alert of its own base and policy only, and the alert of a base that no undecided changeset of the swarm uses any
   * more ends too. The text is the app's own, with the command of the policy and nothing from the output of the check.
   */
  private watchBase(changesetId: string): void {
    const changeset = this.store.get(changesetId);
    if (changeset === undefined) return;
    this.settle(changeset.swarmId, changeset.baseCommit, changeset.policyHash);
  }

  /** A job of a pair changed: the alerts of that pair follow the newest result in every swarm that an undecided changeset on the pair belongs to, and in the swarm that asked for the job. */
  private watchPair(event: BaseChangedEvent): void {
    const swarms = new Set<SwarmId>([event.swarmId]);
    for (const changeset of this.store.list({ states: UNDECIDED_STATES })) {
      if (changeset.baseCommit === event.commitId && changeset.policyHash === event.policyHash) swarms.add(changeset.swarmId);
    }
    for (const swarmId of swarms) this.settle(swarmId, event.commitId, event.policyHash);
  }

  private settle(swarmId: SwarmId, baseCommit: string, policyHash: string): void {
    const used = this.basesInUse(swarmId);
    const key = baseAlertKey(swarmId, baseCommit, policyHash);
    const result = this.baseResult(baseCommit, policyHash);
    if (result.state === 'green') {
      this.alerted.delete(key);
      this.inbox.resolveByDedupeKey(key, 'superseded');
    } else if (result.state === 'red' && used.has(key) && !this.alerted.has(key)) {
      this.alerted.add(key);
      this.redBaseAlert(swarmId, baseCommit, policyHash, key, result);
    }
    this.settleNoTests(swarmId, baseCommit, policyHash, used, result);
    this.resolveUnusedBaseAlerts(swarmId, used);
  }

  /** The newest result of the base: only a job that ended `green` or `red` has one. */
  private baseResult(baseCommit: string, policyHash: string): BaseResult {
    if (this.bases !== undefined) {
      const verdict = this.bases.verdict(baseCommit, policyHash);
      return { state: verdict.state === 'green' || verdict.state === 'red' ? verdict.state : 'none', check: verdict.check, baseline: verdict.baseline, ...(verdict.job === undefined ? {} : { job: { id: verdict.job.id, state: verdict.job.state } }) };
    }
    const row = this.store.baseCheck(baseCommit, policyHash);
    return { state: row?.outcome === 'passed' ? 'green' : row?.outcome === 'failed' || row?.outcome === 'timed_out' ? 'red' : 'none', check: row, baseline: undefined };
  }

  private redBaseAlert(swarmId: SwarmId, baseCommit: string, policyHash: string, key: string, result: BaseResult): void {
    const command = this.commandOf(result, policyHash);
    const shown = shownCommand(command);
    const failing = failingTests(result.baseline);
    this.item({
      kind: 'alert',
      urgency: 'high',
      origin: BASE_ALERT_ORIGIN,
      message: `The check fails on the base commit, also on a second run: ${shown}`,
      details: `The check fails on the base commit, also on a second run: ${command}. Reviews stay at rung C until the base is green: fix the base, or change check.command in the policy.${failing === null ? '' : ` ${failing} ${failing === 1 ? 'test fails' : 'tests fail'} on the base.`}`,
      payload: this.payload(swarmId, baseCommit, policyHash, result, failing),
      dedupeKey: key,
      swarmId,
    });
  }

  /** The info alert of a base whose check ran fewer tests than the policy asks for; a result with enough tests ends it. */
  private settleNoTests(swarmId: SwarmId, baseCommit: string, policyHash: string, used: ReadonlySet<string>, result: BaseResult): void {
    const key = baseNoTestsAlertKey(swarmId, baseCommit, policyHash);
    const state = result.baseline?.state;
    if (state === 'no_tests') {
      if (!used.has(key) || this.alerted.has(key)) return;
      this.alerted.add(key);
      const command = this.commandOf(result, policyHash);
      const shown = shownCommand(command);
      this.item({
        kind: 'alert',
        urgency: 'normal',
        origin: BASE_NO_TESTS_ALERT_ORIGIN,
        message: `The check runs no tests on the base commit: ${shown}. Changesets cannot be accepted at rung A.`,
        payload: this.payload(swarmId, baseCommit, policyHash, result, null),
        dedupeKey: key,
        swarmId,
      });
    } else if (state === 'clean' || state === 'flaky' || state === 'red') {
      this.alerted.delete(key);
      this.inbox.resolveByDedupeKey(key, 'superseded');
    }
  }

  private payload(swarmId: SwarmId, baseCommit: string, policyHash: string, result: BaseResult, failing: number | null): BaseAlertPayload {
    return { swarmId, baseCommit, policyHash, ...(result.job === undefined ? {} : { jobId: result.job.id, state: result.job.state }), failing, canFix: this.facts.swarm(swarmId)?.purpose?.kind !== 'base_fix' };
  }

  /** The command of the run that decided, else the one of the stored policy of the pair. */
  private commandOf(result: BaseResult, policyHash: string): string {
    return (result.check?.command ?? this.store.policy(policyHash)?.effective.check?.command ?? []).join(' ');
  }

  /** The alert keys of the bases that the undecided changesets of the swarm stand on, of both alerts. */
  private basesInUse(swarmId: SwarmId): Set<string> {
    const keys = new Set<string>();
    for (const changeset of this.store.list({ swarmId, states: UNDECIDED_STATES })) {
      keys.add(baseAlertKey(swarmId, changeset.baseCommit, changeset.policyHash));
      keys.add(baseNoTestsAlertKey(swarmId, changeset.baseCommit, changeset.policyHash));
    }
    return keys;
  }

  /** The key leaves `alerted`: the app ended the alert, the user did not dismiss it, and the base in use again is a new alert. */
  private resolveUnusedBaseAlerts(swarmId: SwarmId, used: ReadonlySet<string>): void {
    const prefixes = [`review:base:${swarmId}:`, `review:base_no_tests:${swarmId}:`];
    for (const open of this.inbox.list({ kinds: ['alert'], states: ['new', 'seen', 'snoozed'] })) {
      if ((open.origin !== BASE_ALERT_ORIGIN && open.origin !== BASE_NO_TESTS_ALERT_ORIGIN) || open.dedupeKey === undefined || !prefixes.some((prefix) => open.dedupeKey!.startsWith(prefix)) || used.has(open.dedupeKey)) continue;
      this.alerted.delete(open.dedupeKey);
      this.inbox.resolve(open.id, 'superseded');
    }
  }

  private follow(changesetId: string): void {
    const changeset = this.store.get(changesetId);
    if (changeset === undefined || this.store.latest(changeset.swarmId, changeset.agent)?.id !== changeset.id) return;
    const key = reviewItemKey(changeset.swarmId, changeset.agent);
    const last = this.store.decisions(changeset.id).at(-1);
    switch (changeset.state) {
      case 'awaiting_human':
        this.post(changeset, this.awaitingMessage(changeset, last));
        return;
      case 'queued_for_budget':
        this.post(changeset, `${changeset.agent}: waiting for review budget; rung ${changeset.rung}`);
        return;
      case 'accepted':
        this.inbox.resolveByDedupeKey(key, last?.actor === 'user' ? 'approved' : 'superseded');
        return;
      case 'rejected':
        this.inbox.resolveByDedupeKey(key, 'denied');
        return;
      case 'sent_back':
        this.inbox.resolveByDedupeKey(key, 'acted');
        return;
      default:
    }
  }

  private awaitingMessage(changeset: ChangesetRecord, last: DecisionRecord | undefined): string {
    const why = cleanLine(last?.reason ?? 'no reason given');
    if (last?.action === 'undeliverable') return `${changeset.agent}: the send-back could not reach the agent (${why})`;
    if (last?.action === 'no_new_capture') return `${changeset.agent} ended without new work after the send-back (${why}); the earlier work is shown again at rung ${changeset.rung}`;
    return this.message(changeset);
  }

  private message(changeset: ChangesetRecord): string {
    const goal = this.facts.swarm(changeset.swarmId)?.goal.split('\n')[0] ?? changeset.swarmId;
    const reasons = this.store.reasons(changeset.id).sort((a, b) => rungIndex(b.minRung) - rungIndex(a.minRung));
    const ids = [...new Set(reasons.map((reason) => reason.id))].slice(0, 3).map((id) => {
      const fresh = newFailuresOf(reasons.find((reason) => reason.id === id));
      return fresh === undefined ? id : `${id} (${fresh} new ${fresh === 1 ? 'failure' : 'failures'})`;
    });
    return `${changeset.agent} in ${goal}: rung ${changeset.rung}${ids.length === 0 ? '' : `, ${ids.join(', ')}`}`;
  }

  private post(changeset: ChangesetRecord, message: string): void {
    const report = this.store.reports(changeset.id).at(-1);
    const payload: ReviewItemPayload = {
      swarmId: changeset.swarmId,
      agent: changeset.agent,
      changesetId: changeset.id,
      rung: changeset.rung,
      contentHash: changeset.contentHash,
      state: changeset.state,
      cardAccept: rungIndex(changeset.rung) <= rungIndex('C') && !(report?.findings ?? []).some((finding) => BLOCKING_SEVERITIES.includes(finding.severity)),
      hasReport: report !== undefined,
    };
    this.item({
      kind: 'review',
      urgency: changeset.floor === 'A' ? 'normal' : 'high',
      origin: REVIEW_ITEM_ORIGIN,
      message,
      linkAnchor: { changesetId: changeset.id },
      payload,
      dedupeKey: reviewItemKey(changeset.swarmId, changeset.agent),
      swarmId: changeset.swarmId,
    });
  }

  pipelineFailed(swarmId: SwarmId, agent: string, error: string): void {
    this.pendingFailures.set(`review:pipeline:${swarmId}:${agent}`, { swarmId, agent, error });
    this.safely(() => undefined);
  }

  /** A capture failed: Retry and Open on the card. */
  captureFailed(swarmId: SwarmId, agent: string, error: string): void {
    this.safely(() =>
      this.item({ kind: 'failure', urgency: 'normal', origin: 'review:capture', ...(cleanLine(error).length > 80 || cleanLine(`Agide could not capture the work of ${agent}: ${error}`).length > MESSAGE_MAX ? { details: cutAtCharacter(`Agide could not capture the work of ${agent}: ${error}`, DETAILS_MAX) } : {}), message: `Agide could not capture the work of ${agent}: ${cutAtCharacter(cleanLine(error), 80)}`, dedupeKey: `review:capture:${swarmId}:${agent}`, swarmId }),
    );
  }

  /** The repository changed outside the agent's worktree (`repo.armed`, `repo.ref_moved`); `what` says which refs and files. */
  repositoryChanged(swarmId: SwarmId, what: string, repoDifferenceHash?: string): boolean {
    return this.safely(() => this.repositoryItem(swarmId, `${changedText(swarmId)}${what}`, repoDifferenceHash));
  }

  private repositoryItem(swarmId: SwarmId, text: string, repoDifferenceHash?: string): void {
    this.item({
      kind: 'alert',
      urgency: 'high',
      origin: REPO_ALERT_ORIGIN,
      ...cardText(text),
      payload: { swarmId, ...(repoDifferenceHash === undefined ? {} : { repoDifferenceHash }) },
      dedupeKey: repositoryAlertKey(swarmId),
      swarmId,
    });
  }

  /** The last alert about the repository of a swarm, open or done, until the user accepts its change or the repository is back. */
  repositoryAlert(swarmId: SwarmId): InboxItem | undefined {
    const last = this.inbox.list({ kinds: ['alert'] }).find((item) => item.origin === REPO_ALERT_ORIGIN && (item.payload as { readonly swarmId?: unknown } | undefined)?.swarmId === swarmId);
    return last?.resolution === 'approved' || last?.resolution === 'superseded' ? undefined : last;
  }

  /**
   * The change that the last alert showed is gone. Whoever made it can also put it back, after a planted program ran, so
   * an alert that the user did not answer stays and says so. One that the user dismissed or snoozed ends, so that the
   * same change is shown when it comes again.
   */
  repositoryRestored(swarmId: SwarmId): void {
    this.safely(() => {
      const last = this.repositoryAlert(swarmId);
      if (last === undefined) return;
      if (last.state === 'new' || last.state === 'seen') {
        const shown = last.details ?? last.message;
        const restored = `The repository of ${swarmId} looks as before at the last comparison. It had changed outside the agents' worktrees: `;
        if (!shown.startsWith(restored)) this.repositoryItem(swarmId, `${restored}${shown.replace(changedText(swarmId), '')}`);
        return;
      }
      if (last.state === 'done') this.inbox.reopen(last.id);
      this.inbox.resolve(last.id, 'superseded');
    });
  }

  /** The base policy could not be read; the default applies. */
  policyInvalid(repoPath: string, baseCommit: string): void {
    this.safely(() =>
      this.item({ kind: 'alert', urgency: 'normal', origin: 'review:policy', message: `The review policy of ${repoPath} is not valid; the default policy applies`, dedupeKey: `review:policy:${repoPath}:${baseCommit}`, swarmId: undefined }),
    );
  }

  /** Resolves the open item of an agent run, such as a repository alert the user accepted. */
  resolve(dedupeKey: string, resolution: Resolution): void {
    this.safely(() => this.inbox.resolveByDedupeKey(dedupeKey, resolution));
  }

  private item(input: Omit<NewItem, 'folderId' | 'source' | 'textAuthor'> & { readonly swarmId: SwarmId | undefined }): void {
    const { swarmId, ...rest } = input;
    const folderId = (swarmId === undefined ? undefined : this.facts.folderOf(swarmId)) ?? null;
    const item: NewItem = { ...rest, folderId, source: SOURCE, textAuthor: 'app', message: capped(input.message) };
    try { this.inbox.post(item); }
    catch (error) {
      // The folder can be gone. An item that is invalid for another reason is refused at the top as well.
      if (!(error instanceof InboxError) || error.code !== 'invalid' || folderId === null) throw error;
      this.inbox.post({ ...item, folderId: null });
    }
  }

  /** An item that cannot be posted must not stop the review. */
  private safely(work: () => unknown): boolean {
    let done = true;
    try {
      work();
    } catch (error) {
      console.warn('review: inbox operation failed', error);
      done = false;
    }
    for (const [dedupeKey, { swarmId, agent, error }] of this.pendingFailures) {
      try {
        this.item({ kind: 'failure', urgency: 'normal', origin: 'review:pipeline', message: `Review processing failed for ${agent}: ${cleanLine(error).slice(0, 80)}`, dedupeKey, swarmId });
        this.pendingFailures.delete(dedupeKey);
      } catch (error) {
        console.warn('review: inbox item failed', error);
      }
    }
    return done;
  }
}

/** The newest result of a base, as the alerts read it. */
interface BaseResult {
  readonly state: 'green' | 'red' | 'none';
  readonly check: CheckRecord | undefined;
  readonly baseline: Baseline | undefined;
  readonly job?: { readonly id: string; readonly state: NonNullable<BaseAlertPayload['state']> };
}

/** The tests that fail in every run of the job, when its reports are parsed; null when they are not. */
const failingTests = (baseline: Baseline | undefined): number | null => (baseline === undefined || baseline.state === 'unparsed' ? null : baseline.known.length);

/** The count that the evidence of `check.failed` and `check.known_failures` holds; names and messages are not in evidence. */
function newFailuresOf(reason: Pick<Reason, 'evidence'> | undefined): number | undefined {
  const count = (reason?.evidence as { newFailures?: unknown } | undefined)?.newFailures;
  return typeof count === 'number' && count > 0 ? count : undefined;
}

const NAME_LIMIT = 3;

/** The first of a list of names, and that there are more. */
const firstOf = (names: readonly string[]): string => `${names.slice(0, NAME_LIMIT).join(', ')}${names.length > NAME_LIMIT ? ' and more' : ''}`;

/** The armed categories with their files and the moved refs of the repository reasons, in one line; the names come from the repository, so they are cleaned like any inbox text. */
export function describeRepoChange(reasons: readonly Pick<Reason, 'id' | 'evidence'>[]): string {
  const parts: string[] = [];
  for (const reason of reasons) {
    const evidence = reason.evidence as { files?: unknown; committed?: unknown; changed?: unknown; unreadable?: unknown };
    const [files, committed] = [evidence.files, evidence.committed].map((names) => (Array.isArray(names) ? names.map(String) : [])) as [string[], string[]];
    if (reason.id === 'repo.armed') {
      const { changed, unreadable } = evidence;
      if (!Array.isArray(changed)) continue;
      parts.push(changed.includes('commondir') ? `Git reads another repository through ${firstOf(files)}; remove this file` : `configuration changed (${changed.map(String).join(', ')}${files.length === 0 ? '' : `: ${firstOf(files)}`})`);
      if (unreadable !== undefined) parts.push(`the app cannot read the repository: ${String(unreadable)}`);
    } else if (reason.id === 'repo.ref_moved') {
      const changes = ((reason.evidence as { changes?: unknown }).changes ?? []) as { ref?: unknown; change?: unknown }[];
      parts.push(firstOf(changes.map((entry) => `${String(entry.ref)} ${String(entry.change)}`)));
      if (committed.length > 0) parts.push(`new commits change ${firstOf(committed)}`);
      const checkedOut = files.filter((file) => !committed.includes(file));
      if (checkedOut.length > 0) parts.push(`the checkout changed ${firstOf(checkedOut)}`);
    } else if (reason.id === 'reviewer.user_config_changed') {
      parts.push('a user-level Claude file changed, so reviewers stay stopped until you accept');
    }
  }
  return cleanLine(parts.join('; ') || 'what changed could not be read');
}
