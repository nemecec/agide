import { dirname, join } from 'node:path';
import { gitLockObserved, gitConfigProblem, renderGitConfig } from '../profile/toolFiles';
import type { CommandResult } from '../commands/types';
import type { InboxEvent, InboxItem, InboxService } from '../inbox/types';
import { ITEM_STATES } from '../inbox/types';
import type { Timers } from '../inbox/ViewTracker';
import type { ProfileSettings } from '../profile/types';
import type { SessionEvent, SessionInfo, SessionService } from '../session/types';
import { SURFACE_CLAUDE_SESSION, SURFACE_PROFILE_SETUP } from '../surfaces/types';
import type { LeafNode, NodeId, TreeEvent, TreeNode, TreeService } from '../tree/types';
import { CopyEngine } from './copy/CopyEngine';
import type { CopyFs } from './copy/fsPort';
import { shellCommand } from './copy/shell';
import type { CopyListing, CopyPreview, CopyResult } from './copy/types';
import type { SetupEvent } from './events';
import { GithubLogin, type GithubLoginSpawn } from './githubLogin';
import { planSeeding, planStep, type SeedingPlan } from './plan';
import { buildReminder, reminderKey, SETUP_ORIGIN } from './reminders';
import type { SetupRunners } from './runners';
import type { SetupStateStore } from './stateStore';
import { computeSteps, isIsolated, loginRepostDue, pendingSteps, STEP_TABLE, stepApplies, type ReminderFacts, type StepInputs } from './steps';
import {
  CHECKED_STEPS,
  STEP_IDS,
  type CheckedStep,
  type CheckResult,
  type GithubLoginProgress,
  type SetupGithubInfo,
  type SetupLoginStartResult,
  type SetupOpenResult,
  type SetupSetSshInput,
  type SetupStatus,
  type StepId,
} from './types';

/** `not_applicable`: the profile has no such step. */
export type SetupErrorCode = 'invalid' | 'failed' | 'not_applicable';

export class SetupError extends Error {
  constructor(
    readonly code: SetupErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SetupError';
  }
}

export const POLL_MS = 3000;
export const LOGIN_SESSION_TITLE = 'Claude login';

export interface SetupDeps {
  readonly profileName: () => string;
  readonly settings: () => ProfileSettings;
  /** The seeding marker and the copy record of the profile. */
  readonly state: SetupStateStore;
  readonly updateSettings: (change: Partial<Omit<ProfileSettings, 'schema'>>) => ProfileSettings;
  readonly tree: TreeService;
  readonly inbox: InboxService;
  readonly sessions: Pick<SessionService, 'list' | 'subscribe'>;
  /** Runs a command as the user: `session_create`, `ui_focus_node` and `ui_open_to_side`. */
  readonly invoke: (id: string, input: unknown) => Promise<CommandResult>;
  readonly emit: (event: SetupEvent) => void;
  readonly runners: SetupRunners;
  /** The environment of the profile's tools, or undefined when the profile has no folder of its own on disk. */
  readonly toolEnv: () => Record<string, string> | undefined;
  /** The `GH_CONFIG_DIR` of the profile. */
  readonly githubConfigDir: () => string | undefined;
  /** Where the login terminal runs. Creates the directory. */
  readonly loginCwd: () => string;
  readonly copy: CopyEngine;
  readonly fs: CopyFs;
  readonly gitProblem?: typeof gitConfigProblem;
  readonly timers: Timers;
  readonly now?: () => Date;
  readonly githubSpawn?: GithubLoginSpawn | undefined;
  readonly pollMs?: number;
  readonly onError?: (error: unknown) => void;
}

const isLeaf = (node: TreeNode): node is LeafNode => node.kind === 'leaf';
const isStepLeaf = (node: TreeNode): node is LeafNode => isLeaf(node) && node.surfaceType === SURFACE_PROFILE_SETUP;
const hasControlCharacter = (value: string): boolean => [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
const stepOf = (item: InboxItem): StepId | undefined => {
  const step = (item.payload as { step?: unknown } | undefined)?.step;
  return STEP_IDS.find((id) => id === step);
};

/**
 * The profile setup of 0052: the folder of step leaves, their reminders, the checks of the tools and the actions of the
 * steps. A step's state is derived from the settings, the latest check results, and the reminders and leaves that exist.
 */
export class SetupService {
  private readonly checks: Partial<Record<CheckedStep, CheckResult>> = {};
  private readonly unsubscribe: (() => void)[];
  private readonly github: GithubLogin;
  private chain: Promise<unknown> = Promise.resolve();
  /** The folder that this service made. No title makes a folder the setup folder: an agent can give the folder of its own scope any title. */
  private folderId: NodeId | undefined;
  /** The one folder that held step leaves at the start. In a profile without a stored id it is the setup folder while it holds one, and its id is not stored. */
  private earlierFolderId: NodeId | undefined;
  private lastPublished = '';
  private focusPending = false;
  private readonly initialContext: Promise<CommandResult>;
  private asked = false;
  private disposed = false;
  private lastStatus: SetupStatus = { needed: false, steps: [], allSet: true };
  private pollTimer: unknown;
  /** Settles when the checks and the seeding of the start are over. */
  readonly started: Promise<void>;

  constructor(private readonly deps: SetupDeps) {
    this.initialContext = deps.invoke('ui_get_context', {});
    this.github = new GithubLogin({
      spawn: deps.githubSpawn ?? (() => {
        throw new Error('no spawner');
      }),
      env: () => this.githubEnv(),
      timers: deps.timers,
      emit: (progress) => deps.emit({ type: 'setup.github_login', ...progress }),
      afterSuccess: async () => {
        await this.check(['github']);
        return this.checks.github?.ok === true;
      },
    });
    this.guard(() => this.recallFolder());
    this.unsubscribe = [
      deps.tree.subscribe((event) => this.guard(() => this.onTree(event))),
      deps.inbox.subscribe((event) => this.guard(() => this.onInbox(event))),
      deps.sessions.subscribe((event) => this.guard(() => this.onSession(event))),
    ];
    this.started = this.serial(() => this.start());
  }

  // Status

  /** The status now. Settings-derived steps that became done resolve their reminders here. */
  status(): SetupStatus {
    this.asked = true;
    this.guard(() => this.reconcile());
    const status = this.compute().status;
    this.publish(status);
    this.maybeFocus(status);
    return status;
  }

  /** The setup folder, while the tree has it. Unlike `status` it only reads: no reminder ends and the focus stays. */
  folder(): NodeId | undefined {
    return this.findFolder();
  }

  private compute(): { inputs: StepInputs; status: SetupStatus } {
    const settings = this.deps.settings();
    const folderId = this.findFolder();
    const inputs: StepInputs = { settings, state: this.deps.state.read(), checks: this.checks, reminders: this.reminderFacts(), leaves: this.stepLeaves(folderId), folderId };
    let status = computeSteps(inputs);
    const config = this.deps.toolEnv()?.['GIT_CONFIG_GLOBAL'];
    const problem = config === undefined ? undefined : (this.deps.gitProblem ?? gitConfigProblem)(config, renderGitConfig(settings, { tools: { sshConfig: join(dirname(config), 'ssh_config') } }));
    if (problem !== undefined) status = { ...status, steps: status.steps.map((step) => step.id === 'git' ? { ...step, state: inputs.state.dismissedRepairs?.includes('git') ? 'skipped' : 'open', detail: problem } : step) };
    if (settings.tools.mode === 'isolated' && settings.tools.ssh !== undefined) {
      const ssh = settings.tools.ssh;
      if (this.deps.fs.stat(ssh.agentSocket) === undefined || this.deps.fs.stat(ssh.publicKeyFile)?.kind !== 'file') {
        status = { ...status, steps: status.steps.map((step) => step.id === 'ssh' ? { ...step, state: (inputs.state.dismissedRepairs?.includes('ssh')) ? 'skipped' : 'open', detail: 'The ssh socket or public key file is missing. Enter the current paths and save.' } : step) };
      }
    }
    const dismissedRepairs = inputs.state.dismissedRepairs?.filter((id) => ((id === 'git' && config !== undefined && gitLockObserved(config)) || status.steps.some((step) => step.id === id && step.detail !== undefined)));
    if (dismissedRepairs?.length !== inputs.state.dismissedRepairs?.length) this.deps.state.update({ dismissedRepairs: dismissedRepairs ?? [] });
    status = { ...status, allSet: status.steps.every((step) => !step.required || step.state === 'done') };
    this.lastStatus = status;
    return { inputs, status };
  }

  /** The step leaves that lie directly in the folder. */
  private stepLeaves(folderId: NodeId | undefined): Partial<Record<StepId, NodeId>> {
    const leaves: Partial<Record<StepId, NodeId>> = {};
    for (const node of folderId === undefined ? [] : this.deps.tree.children(folderId).filter(isStepLeaf)) {
      const step = STEP_IDS.find((id) => id === node.surfaceId);
      if (step !== undefined) leaves[step] = node.id;
    }
    return leaves;
  }

  private reminderFacts(): Partial<Record<StepId, ReminderFacts>> {
    const facts: Partial<Record<StepId, ReminderFacts>> = {};
    const items = this.deps.inbox.list({ kinds: ['reminder'], sources: ['app'], states: ITEM_STATES }).filter((item) => item.origin === SETUP_ORIGIN);
    const newest = (a: InboxItem, b: InboxItem): number => b.createdAt.localeCompare(a.createdAt) || b.updatedAt.localeCompare(a.updatedAt);
    for (const step of STEP_IDS) {
      const own = items.filter((item) => stepOf(item) === step).sort(newest);
      const open = own.find((item) => item.state !== 'done');
      const latest = open ?? own[0];
      if (latest === undefined) continue;
      facts[step] = {
        ...(open === undefined ? {} : { open: { id: open.id } }),
        latest: { id: latest.id, ...(latest.resolution === undefined ? {} : { resolution: latest.resolution }) },
      };
    }
    return facts;
  }

  private findFolder(): NodeId | undefined {
    if (this.folderId !== undefined) return this.deps.tree.get(this.folderId)?.id;
    return this.earlierFolderId !== undefined && this.deps.tree.children(this.earlierFolderId).some(isStepLeaf) ? this.earlierFolderId : undefined;
  }

  /** The id that is stored, and for a profile without one the folder that holds the step leaves. The user can have put such a leaf into the folder of an agent, so that folder is not stored. */
  private recallFolder(): void {
    this.folderId = this.deps.state.read().folderId;
    const holders = new Set(this.deps.tree.list().flatMap((node) => (isStepLeaf(node) && node.parentId !== null ? [node.parentId] : [])));
    if (holders.size === 1) [this.earlierFolderId] = holders;
  }

  private storeFolder(): void {
    if (this.folderId !== undefined && this.deps.state.read().folderId !== this.folderId) this.deps.state.update({ folderId: this.folderId });
  }

  /** Makes the setup folder and moves the step leaves of other folders into it. An id that cannot be stored holds for the run, and `reconcile` tries again. */
  private createFolder(): NodeId {
    const { id } = this.deps.tree.createFolder({ title: `Set up ${this.deps.profileName()}`, titleSource: 'app', parentId: null, index: 0 });
    this.folderId = id;
    this.guard(() => this.storeFolder());
    const present = new Set(this.deps.tree.list().filter(isStepLeaf).map((leaf) => leaf.surfaceId));
    for (const step of STEP_IDS) if (present.has(step)) this.placeLeaf(id, step);
    return id;
  }

  private publish(status: SetupStatus): void {
    const text = JSON.stringify(status);
    if (text === this.lastPublished) return;
    this.lastPublished = text;
    this.deps.emit({ type: 'setup.changed', status });
  }

  private guard(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.deps.onError?.(error);
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // Start, seeding and reconciling

  private async start(): Promise<void> {
    try {
      if (!isIsolated(this.deps.settings())) return;
      await this.runChecks(CHECKED_STEPS);
      if (this.disposed) return;
      if (this.deps.state.read().seededAt === undefined) this.seed();
      else this.reconcile();
      const status = this.compute().status;
      this.publish(status);
      this.maybeFocus(status);
      this.syncPolling();
    } catch (error) {
      this.deps.onError?.(error);
    }
  }

  private seed(): void {
    this.applyPlan(this.compute().status);
    this.markSeeded();
    this.focusPending = true;
    this.reconcile();
  }

  private markSeeded(): void {
    if (this.deps.state.read().seededAt !== undefined) return;
    this.deps.state.update({ seededAt: (this.deps.now?.() ?? new Date()).toISOString() });
  }

  /** Creates the folder, the leaves and the reminders the plan names. */
  private applyPlan(status: SetupStatus, plan: SeedingPlan = planSeeding(status)): SetupStatus {
    const folderId = plan.createFolder ? this.createFolder() : status.folderId;
    const leaves: Partial<Record<StepId, string>> = Object.fromEntries(status.steps.flatMap((step) => (step.leafId === undefined ? [] : [[step.id, step.leafId]])));
    if (folderId !== undefined) {
      for (const step of plan.createLeaves) leaves[step] = this.placeLeaf(folderId, step);
    }
    for (const step of plan.postReminders) {
      const leafId = leaves[step];
      if (leafId !== undefined) this.deps.inbox.post(buildReminder(step, leafId));
    }
    return this.compute().status;
  }

  /** The leaf of the step in the folder. One that lies elsewhere moves there, so that a step has one leaf and its reminder keeps the link; without one, a leaf is made. */
  private placeLeaf(folderId: NodeId, step: StepId): NodeId {
    const placed = this.stepLeaves(folderId)[step];
    if (placed !== undefined) return placed;
    const spec = STEP_TABLE.find((candidate) => candidate.id === step);
    const rank = (id: string): number => STEP_TABLE.findIndex((candidate) => candidate.id === id);
    const index = this.deps.tree.children(folderId).filter((node) => isStepLeaf(node) && rank(node.surfaceId) < rank(step)).length;
    const elsewhere = this.deps.tree.list().find((node) => isStepLeaf(node) && node.surfaceId === step);
    if (elsewhere !== undefined) return this.deps.tree.move(elsewhere.id, { parentId: folderId, index }).id;
    return this.deps.tree.createLeaf({ title: spec?.title ?? step, titleSource: 'app', parentId: folderId, surfaceType: SURFACE_PROFILE_SETUP, surfaceId: step, index }).id;
  }

  /**
   * Dismisses the open reminders of steps that are not in the status (every step, for a profile that is not isolated),
   * resolves the reminders of steps that are done, and posts the login reminder again when the sign-in was lost. It also
   * stores the id of the setup folder when the state file holds another one.
   */
  private reconcile(): void {
    const { inputs, status } = this.compute();
    try {
      this.storeFolder();
    } catch {
      // `createFolder` reported the failure.
    }
    for (const id of STEP_IDS) {
      const open = inputs.reminders[id]?.open;
      if (open !== undefined && status.steps.every((step) => step.id !== id)) this.dismissByApp(() => this.deps.inbox.resolve(open.id, 'dismissed'));
    }
    if (!isIsolated(this.deps.settings())) return;
    for (const step of status.steps) {
      if (inputs.state.seededAt !== undefined && (step.id === 'ssh' || step.id === 'git') && step.detail !== undefined && step.state === 'open' && step.itemId === undefined && !inputs.state.dismissedRepairs?.includes(step.id)) {
        const leafId = step.leafId ?? this.placeLeaf(status.folderId ?? this.createFolder(), step.id);
        this.deps.inbox.post(buildReminder(step.id, leafId));
      }
      if (step.state === 'done' && step.itemId !== undefined) this.deps.inbox.resolve(step.itemId, 'acted');
    }
    if (loginRepostDue(inputs)) {
      const leafId = status.steps.find((step) => step.id === 'login')?.leafId ?? this.placeLeaf(status.folderId ?? this.createFolder(), 'login');
      this.deps.inbox.post(buildReminder('login', leafId, { again: true }));
    }
  }

  private maybeFocus(status: SetupStatus): void {
    if (!this.focusPending || !this.asked) return;
    this.focusPending = false;
    const login = status.steps.find((step) => step.id === 'login');
    const target = login?.state === 'done' ? pendingSteps(status).find((step) => step.leafId !== undefined) : login;
    if (target?.leafId !== undefined) void (async () => {
      const initial = await this.initialContext;
      const current = await this.deps.invoke('ui_get_context', {});
      if (this.disposed || !initial.ok || !current.ok) return;
      const before = (initial.value as Record<string, unknown> | undefined)?.['node.current'];
      const selected = (current.value as Record<string, unknown> | undefined)?.['node.current'];
      if (selected !== undefined && selected !== before) return;
      await this.deps.invoke('ui_focus_node', { nodeId: target.leafId });
    })();
  }

  // Checks

  private async runChecks(steps: readonly CheckedStep[]): Promise<void> {
    const env = this.deps.toolEnv();
    if (env === undefined) return;
    await Promise.all(
      steps.map(async (step) => {
        try {
          const result = await (step === 'login' ? this.deps.runners.claude(env) : this.deps.runners.gh(env));
          this.checks[step] = result.ok === undefined ? { ...this.checks[step], ...result } : result;
        } catch (error) {
          this.deps.onError?.(error);
        }
      }),
    );
  }

  /** Runs the tool checks of the steps, resolves what is done, and answers the new status. */
  check(steps: readonly CheckedStep[] = CHECKED_STEPS): Promise<SetupStatus> {
    return this.serial(async () => {
      if (this.disposed) return this.lastStatus;
      if (!isIsolated(this.deps.settings())) return this.compute().status;
      await this.runChecks(steps);
      if (this.disposed) return this.lastStatus;
      this.reconcile();
      const status = this.compute().status;
      this.publish(status);
      this.syncPolling();
      return status;
    });
  }

  /**
   * Without a step: the folder, the missing leaves and the reminders of every step that is not done are created again,
   * and the first of them is shown. With a step: only that step's leaf (and the folder when missing) and, when the step is
   * not done, its reminder are created again, and that leaf is shown; the other steps stay as they are.
   */
  open(step?: StepId): Promise<SetupOpenResult> {
    return this.serial(async () => {
      if (this.disposed) return { status: this.lastStatus };
      if (!isIsolated(this.deps.settings())) return { status: this.compute().status };
      if (step !== undefined) return this.openStep(step);
      this.reconcile();
      const status = this.applyPlan(this.compute().status);
      this.markSeeded();
      const final = this.compute().status;
      this.publish(final);
      const target = pendingSteps(status).find((candidate) => final.steps.find((other) => other.id === candidate.id)?.leafId !== undefined);
      const nodeId = target === undefined ? undefined : final.steps.find((other) => other.id === target.id)?.leafId;
      if (nodeId !== undefined) await this.deps.invoke('ui_focus_node', { nodeId });
      return { ...(nodeId === undefined ? {} : { focusedNodeId: nodeId }), status: final };
    });
  }

  private async openStep(step: StepId): Promise<SetupOpenResult> {
    const before = this.compute().status;
    if (before.steps.every((candidate) => candidate.id !== step)) return { status: before };
    this.applyPlan(before, planStep(before, step));
    const target = this.compute().status.steps.find((candidate) => candidate.id === step);
    if (target?.state === 'done' && target.itemId !== undefined) this.deps.inbox.resolve(target.itemId, 'acted');
    const status = this.compute().status;
    this.publish(status);
    const nodeId = status.steps.find((candidate) => candidate.id === step)?.leafId;
    if (nodeId !== undefined) await this.deps.invoke('ui_focus_node', { nodeId });
    return { ...(nodeId === undefined ? {} : { focusedNodeId: nodeId }), status };
  }

  // Login terminal

  /** The setup folder can hold sessions that the user started for other work; the login terminal is the one that runs in the login directory. */
  private isLoginTerminal(session: SessionInfo, folderId: NodeId | undefined): boolean {
    return session.folderId === folderId && session.cwd === this.deps.loginCwd();
  }

  private loginSession(folderId: NodeId): { id: string; leafId: string } | undefined {
    const alive = this.deps.sessions.list().find((session) => session.status !== 'exited' && this.isLoginTerminal(session, folderId));
    if (alive === undefined) return undefined;
    const leaf = this.deps.tree.children(folderId).find((node) => isLeaf(node) && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === alive.id);
    return leaf === undefined ? undefined : { id: alive.id, leafId: leaf.id };
  }

  /** Starts the login terminal in the setup folder, or shows the one that still runs, and puts it beside the login step leaf. */
  async loginStart(): Promise<SetupLoginStartResult> {
    if (!isIsolated(this.deps.settings())) throw new SetupError('invalid', 'this profile uses the Claude login of the environment');
    let status = this.compute().status;
    if (status.steps.find((step) => step.id === 'login')?.leafId === undefined) {
      this.placeLeaf(status.folderId ?? this.createFolder(), 'login');
      status = this.compute().status;
    }
    const folderId = status.folderId as string;
    const stepLeaf = status.steps.find((step) => step.id === 'login')?.leafId as string;
    let session = this.loginSession(folderId);
    const reused = session !== undefined;
    if (session === undefined) {
      const created = await this.deps.invoke('session_create', { folderId, cwd: this.deps.loginCwd(), title: LOGIN_SESSION_TITLE, titleSource: 'app' });
      if (!created.ok) throw new SetupError('failed', created.error.message);
      const value = created.value as { sessionId: string; leafId: string };
      session = { id: value.sessionId, leafId: value.leafId };
    }
    const result = { sessionId: session.id, leafId: session.leafId, reused };
    if (this.disposed) return result;
    await this.deps.invoke('ui_focus_node', { nodeId: stepLeaf });
    if (this.disposed) return result;
    await this.deps.invoke('ui_open_to_side', { nodeId: session.leafId });
    this.syncPolling();
    return result;
  }

  // Polling while a login session runs

  private loginRunning(): boolean {
    const folderId = this.findFolder();
    return folderId !== undefined && this.deps.sessions.list().some((session) => session.status !== 'exited' && this.isLoginTerminal(session, folderId));
  }

  private syncPolling(): void {
    if (this.disposed) return;
    const wanted = isIsolated(this.deps.settings()) && this.loginRunning() && this.checks.login?.ok !== true;
    if (wanted && this.pollTimer === undefined) this.schedulePoll();
    if (!wanted && this.pollTimer !== undefined) {
      this.deps.timers.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private schedulePoll(): void {
    this.pollTimer = this.deps.timers.setTimeout(() => {
      this.pollTimer = undefined;
      void this.check(['login']).then(
        () => undefined,
        (error: unknown) => this.deps.onError?.(error),
      );
    }, this.deps.pollMs ?? POLL_MS);
  }

  // Events of the tree, the inbox and the sessions

  private appDismissal = false;

  private dismissByApp(action: () => void): void {
    this.appDismissal = true;
    try { action(); } finally { this.appDismissal = false; }
  }

  private onTree(event: TreeEvent): void {
    if (event.type !== 'tree.subtree_removed') return;
    const folderGone = event.removed.some((node) => node.id === this.folderId);
    const held = this.stepLeaves(this.findFolder());
    const steps = new Set<StepId>();
    for (const node of event.removed) {
      if (!isStepLeaf(node)) continue;
      const step = STEP_IDS.find((id) => id === node.surfaceId);
      if (step !== undefined) steps.add(step);
    }
    for (const step of folderGone ? STEP_IDS : steps) if (held[step] === undefined) this.dismissByApp(() => this.deps.inbox.resolveByDedupeKey(reminderKey(step), 'dismissed'));
    if (folderGone || steps.size > 0) this.publish(this.compute().status);
    this.syncPolling();
  }

  private onInbox(event: InboxEvent): void {
    if (event.type === 'inbox.item_changed' && event.item.origin === SETUP_ORIGIN) {
      const step = stepOf(event.item);
      if ((step === 'ssh' || step === 'git') && event.item.resolution === 'dismissed' && !this.appDismissal && this.compute().status.steps.some((entry) => entry.id === step && entry.detail !== undefined)) this.deps.state.update({ dismissedRepairs: [...new Set([...(this.deps.state.read().dismissedRepairs ?? []), step])] });
      this.publish(this.compute().status);
    }
  }

  private onSession(event: SessionEvent): void {
    if (event.type === 'session.created' || event.type === 'session.status_changed' || event.type === 'session.closed') this.syncPolling();
    if (event.type === 'session.exited') {
      this.syncPolling();
      if (this.isLoginTerminal(event.session, this.folderId ?? this.earlierFolderId)) void this.check(['login']).then(() => undefined, (error: unknown) => this.deps.onError?.(error));
    }
  }

  // GitHub

  private githubEnv(): Record<string, string> | undefined {
    const env = this.deps.toolEnv();
    const dir = this.deps.githubConfigDir();
    if (env === undefined || dir === undefined) return undefined;
    // gh opens no browser and asks nothing: the step leaf shows the code and the address, and the user opens the address in the system browser.
    return { ...env, GH_CONFIG_DIR: dir, GH_BROWSER: '/usr/bin/true', BROWSER: '/usr/bin/true', GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  }

  private requireIsolated(): void {
    if (!isIsolated(this.deps.settings())) throw new SetupError('invalid', 'this profile uses the tool credentials of the environment');
  }

  githubInfo(): SetupGithubInfo {
    this.requireIsolated();
    const configDir = this.deps.githubConfigDir();
    if (configDir === undefined) throw new SetupError('invalid', 'this profile has no folder of its own for the GitHub sign-in');
    const gitConfig = this.deps.toolEnv()?.['GIT_CONFIG_GLOBAL'];
    if (gitConfig === undefined || this.deps.fs.stat(gitConfig)?.kind !== 'file') throw new SetupError('invalid', 'the profile git configuration is missing; restart the app to create it before signing in from Terminal');
    return { command: shellCommand({ GH_CONFIG_DIR: configDir, GIT_CONFIG_GLOBAL: gitConfig }, ['gh', 'auth', 'login', '--insecure-storage']), configDir, inAppLogin: this.deps.githubSpawn !== undefined };
  }

  githubLoginStart(): GithubLoginProgress {
    this.requireIsolated();
    if (this.deps.githubSpawn === undefined) {
      const progress: GithubLoginProgress = { state: 'failed', message: 'The sign-in inside the app is not available in this build. Use the command for your own Terminal.' };
      this.deps.emit({ type: 'setup.github_login', ...progress });
      return progress;
    }
    return this.github.start();
  }

  githubLoginCancel(): { cancelled: boolean } {
    return { cancelled: this.github.cancel() };
  }

  // Settings steps and the copy

  setSsh(input: SetupSetSshInput): void {
    const current = this.deps.settings();
    if (current.tools.mode !== 'isolated') throw new SetupError('invalid', 'this profile uses the tool credentials of the environment');
    for (const [label, value] of [['agent socket', input.agentSocket], ['public key file', input.publicKeyFile]] as const) {
      if (!value.startsWith('/')) throw new SetupError('invalid', `the ${label} must be an absolute path`);
      if (hasControlCharacter(value)) throw new SetupError('invalid', `the ${label} holds a control character`);
    }
    if (this.deps.fs.stat(input.publicKeyFile)?.kind !== 'file') throw new SetupError('invalid', 'the public key file does not exist');
    this.deps.updateSettings({ tools: { ...current.tools, ssh: { agentSocket: input.agentSocket, publicKeyFile: input.publicKeyFile } } });
    this.status();
  }

  /** The copy commands answer a refusal for a profile that has no copy step. */
  private requireCopyStep(): void {
    if (!stepApplies('copy', this.deps.settings())) throw new SetupError('not_applicable', 'this profile has no copy step: it uses the Claude folder of the CLI or the tool credentials of the environment');
  }

  copySources(): CopyListing {
    this.requireCopyStep();
    return this.deps.copy.listSources();
  }

  copyPreview(source: string, outsideLinks: readonly string[] = []): CopyPreview {
    this.requireCopyStep();
    return this.deps.copy.preview({ source, outsideLinks });
  }

  copyApply(input: Parameters<CopyEngine['apply']>[0]): CopyResult {
    this.requireCopyStep();
    const { appliedAt, source, ...result } = this.deps.copy.apply(input);
    if (result.copied.length > 0) this.deps.state.update({ copy: { appliedAt, source } });
    this.status();
    return result;
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.unsubscribe) off();
    if (this.pollTimer !== undefined) this.deps.timers.clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    this.github.dispose();
  }
}
