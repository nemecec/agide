import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HookItemMapper } from '../../inbox/HookItemMapper';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { PERMISSION_REQUEST_CLOSED } from '../../session/status';
import type { SessionInfo } from '../../session/types';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import { InMemoryHookEndpoint } from '../InMemoryHookEndpoint';
import { approvalPort } from './approvalPort';
import { withCloseSignals } from './closeSignal';
import { CLOSE_GRACE_MS, HeldApprovalBroker } from './HeldApprovalBroker';
import { TerminalDialogReminders } from './terminalDialogReminder';

const WAIT_MINUTES = 15;
const OPEN = ['new', 'seen', 'snoozed'] as const;

/**
 * `named`: each request follows the `PreToolUse` of its call. `together`: calls are announced, and later each asks or runs without
 * a question. `unseen`: no `PreToolUse` reaches the app.
 */
type Order = 'named' | 'together' | 'unseen';

/** What another hook of the user makes of a command after its `PreToolUse`: nothing, a command that no call announces, or one that a call can also announce. */
const REWRITES: Side['rewrites'][] = [{}, { make: 'rtk make' }, { 'make deploy': 'make' }];
const EDITED = 'make edited';

/** One tool call of the simulated CLI, whose dialog and whose held request wait side by side. */
interface Call {
  readonly id: string;
  /** The input of its `PreToolUse`. */
  readonly command: string;
  /** The input of its request. */
  readonly asks: string;
  /** The input of its `PostToolUse`. */
  runs: string;
  /** `waiting` and `expired`: its dialog is in the terminal, the second after the limit. `running`: a `PostToolUse` or nothing follows. */
  state: 'announced' | 'waiting' | 'expired' | 'running' | 'over';
  client: AbortController;
  card: string;
  /** Allowed by an Enter in the terminal, which the app sees at the run at the earliest. */
  entered: boolean;
  /** Asked twice or ran with another input, and no event shows the app which of the requests it had. */
  unsure: boolean;
  /** Announced, and an equal call ran before it asks: the app cannot tell which of the two had the request, so it counts one call more. */
  overtaken: boolean;
  readonly clicks: string[];
  readonly decisions: string[];
}

class App {
  private readonly endpoint = new InMemoryHookEndpoint();
  private readonly tree = new InMemoryTreeService();
  readonly inbox = new InMemoryInboxService(this.tree);
  readonly broker: HeldApprovalBroker;
  readonly mapper: HookItemMapper;
  readonly log: string[] = [];
  readonly sides: readonly Side[];

  constructor(order: Order, random: () => number, rewrites: Side['rewrites'][] = [{}]) {
    const { inbox, tree, endpoint } = this;
    const sessions = { get: (id: string) => ({ id, launchPath: 'pty', title: 'A session' }) as SessionInfo };
    this.broker = new HeldApprovalBroker({ endpoint, waitMinutes: () => WAIT_MINUTES });
    endpoint.addContributor(this.broker);
    const reminders = new TerminalDialogReminders({ inbox, tree, sessions });
    this.mapper = new HookItemMapper({ inbox, tree, sessions, now: () => new Date(), isInView: () => false, notifyNow: () => undefined, approvals: this.broker, reminders });
    this.broker.connect(approvalPort({ inbox, sessions, reminders }));
    withCloseSignals(endpoint, this.broker).subscribe((request) => {
      const event = String(request.payload['hook_event_name']);
      if (event === PERMISSION_REQUEST_CLOSED) this.sides.find((side) => side.id === request.sessionId)?.signalled();
      this.mapper.handle(request.sessionId, event, request.payload);
    });
    this.sides = ['s1', 's2'].map((id) => new Side(id, this, endpoint, endpoint.grant(id).token, order, rewrites[Math.floor(random() * rewrites.length)]!, random));
  }

  async pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    for (const side of this.sides) side.passed(ms);
  }
}

/** A session with its terminal. */
class Side {
  readonly calls: Call[] = [];
  /** Calls that are over and whose card can stay until the next `Stop`, since no event tells the app of their end. */
  stale: Call[] = [];
  /** How many refusals in the terminal the app reported to the session. */
  signals = 0;
  /** How many calls of the turn ended without a `PostToolUse`. */
  private silent = 0;
  private closing: Call[] = [];
  /** The user refused a dialog, and the session did nothing since. */
  private refused = false;
  private count = 0;

  constructor(
    readonly id: string,
    private readonly app: App,
    private readonly endpoint: InMemoryHookEndpoint,
    private readonly token: string,
    private readonly order: Order,
    readonly rewrites: Readonly<Record<string, string>>,
    private readonly random: () => number,
  ) {}

  pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)]!;
  }

  of(...states: Call['state'][]): Call[] {
    return this.calls.filter((call) => states.includes(call.state));
  }

  cards(): string[] {
    return this.app.inbox.list({ sessionId: this.id, states: OPEN, kinds: ['approval'] }).map((item) => item.id).sort();
  }

  reminderOpen(): boolean {
    return this.app.inbox.list({ sessionId: this.id, states: OPEN, kinds: ['input'] }).length > 0;
  }

  passed(ms: number): void {
    for (const call of this.of('waiting')) if (this.app.broker.get(call.card)?.state === 'expired') call.state = 'expired';
    if (ms < CLOSE_GRACE_MS) return;
    this.closing = [];
    expect(this.refused, `${this.where()}: the app reports a refusal in the terminal when the session does nothing more`).toBe(false);
  }

  signalled(): void {
    expect(this.of('waiting').length, `${this.where()}: the session does not read idle while a dialog waits`).toBe(0);
    this.refused = false;
    this.signals += 1;
  }

  add(command: string): Call {
    const asks = this.rewrites[command] ?? command;
    const call: Call = { id: `${this.id}_${++this.count}`, command, asks, runs: asks, state: 'announced', client: new AbortController(), card: '', entered: false, unsure: false, overtaken: false, clicks: [], decisions: [] };
    this.calls.push(call);
    return call;
  }

  async announce(): Promise<void> {
    const command = this.pick(['make', 'make', 'make deploy']);
    const calls = Array.from({ length: this.order === 'together' ? this.pick([1, 2]) : 1 }, () => this.add(command));
    if (this.order !== 'unseen') for (const call of calls) await this.event('PreToolUse', call);
  }

  async ask(call: Call): Promise<void> {
    this.refused = false;
    if (call.overtaken) this.silent += 1;
    // The dialog is the last one of the terminal.
    this.calls.push(...this.calls.splice(this.calls.indexOf(call), 1));
    call.client = new AbortController();
    call.state = 'waiting';
    const before = this.cards();
    this.log(`ask ${call.id}`);
    void this.send('PermissionRequest', call, call.client.signal).then(({ reply }) => {
      const decision = (reply as { hookSpecificOutput?: { decision?: { behavior: string } } } | undefined)?.hookSpecificOutput?.decision;
      if (decision !== undefined) call.decisions.push(decision.behavior);
    });
    await this.app.pass(0);
    const added = this.cards().filter((card) => !before.includes(card));
    expect(added, `${this.where()}: the request has a card of its own`).toHaveLength(1);
    call.card = added[0]!;
  }

  /** The user answers one card; the answer is for the request of that card, and for nothing when its dialog had an Enter before. */
  async answer(call: Call, behavior: 'allow' | 'deny'): Promise<void> {
    this.refused = false;
    this.log(`${behavior} ${call.id}`);
    this.app.broker.answer(call.card, { behavior });
    call.clicks.push(behavior);
    if (call.state === 'waiting') {
      if (behavior === 'deny') this.silent += 1;
      call.state = behavior === 'allow' ? 'running' : 'over';
    }
    call.entered = false;
    expect(() => this.app.broker.answer(call.card, { behavior: 'allow' }), 'a second click allows nothing').toThrow(expect.objectContaining({ code: 'not_waiting' }));
    await this.app.pass(0);
  }

  /** An Enter leaves the request open. Where `closes` is set, the CLI closes it as it does after an Esc. The user can edit the input in the dialog. */
  async enter(call: Call, closes: boolean, edits = false): Promise<void> {
    this.log(`enter ${call.id}${edits ? ' edited' : ''}`);
    if (edits) {
      call.runs = EDITED;
      // Without the announced input, or with a request of another input than announced, nothing ties the run to the request.
      if (this.order === 'unseen' || call.asks !== call.command) this.blur(call);
    }
    call.entered = call.state === 'expired' || !closes;
    if (closes && call.state === 'waiting') await this.close(call);
    call.state = 'running';
  }

  async refuse(call: Call): Promise<void> {
    this.silent += 1;
    // A card or a reminder that is left counts as a dialog for the app.
    const others = this.reminderOpen() || this.cards().some((card) => card !== call.card);
    await this.close(call);
    call.state = 'over';
    this.refused = !others;
  }

  /** The hook of the request ends and the CLI asks again for the same call. */
  async repeat(call: Call): Promise<void> {
    if (this.order === 'unseen') this.blur(call);
    await this.close(call);
    await this.ask(call);
  }

  async ran(call: Call): Promise<void> {
    call.state = 'over';
    for (const other of this.of('announced')) if (other.asks === call.asks) other.overtaken = true;
    const answeredThere = call.entered && !call.unsure;
    call.entered = false;
    await this.event('PostToolUse', call);
    if (call.unsure) this.stale.push(call);
    if (answeredThere) {
      const before = this.calls.slice(0, this.calls.indexOf(call)).filter((other) => other.asks === call.asks);
      this.stale = this.stale.filter((other) => !before.includes(other));
      for (const other of before) other.entered = false;
    }
  }

  fail(call: Call): void {
    this.log(`fail ${call.id}`);
    this.silent += 1;
    call.state = 'over';
    this.stale.push(call);
  }

  /** The result of a background agent arrives as a prompt. */
  async notify(): Promise<void> {
    await this.event('UserPromptSubmit', undefined, { prompt: '<task-notification>\n<status>completed</status>' });
  }

  /** An Esc: the turn ends with no `Stop`, and the user writes the next prompt. */
  async interrupt(): Promise<void> {
    for (const call of this.of('waiting')) await this.close(call);
    this.over();
    await this.app.pass(this.pick([0, CLOSE_GRACE_MS]));
    await this.event('UserPromptSubmit', undefined, { prompt: 'go on' });
  }

  async stop(): Promise<void> {
    this.ended();
    await this.event('Stop');
  }

  async exit(): Promise<void> {
    this.log(`${this.id} exit`);
    this.ended();
    this.app.broker.forget(this.id);
    this.app.mapper.exited(this.id, 0, null);
    await this.app.pass(0);
  }

  check(): void {
    const where = this.where();
    for (const call of this.calls) expect(call.decisions, `${where}: ${call.id} gets the answers of its own card only`).toEqual(call.clicks);
    const open = this.cards();
    const waiting = this.of('waiting').map((call) => call.card);
    expect(waiting.filter((card) => !open.includes(card)), `${where}: each waiting request keeps its card`).toEqual([]);
    if (this.of('expired').length > 0) expect(this.reminderOpen(), `${where}: the reminder stays while an expired dialog waits`).toBe(true);
    if (this.of('waiting', 'expired').length > 0) expect(this.app.broker.holdsDialog(this.id), `${where}: a dialog waits`).toBe(true);
    const left = open.filter((card) => !waiting.includes(card));
    if (this.order === 'named') {
      const known = [...this.of('running'), ...this.closing, ...this.stale].map((call) => call.card);
      expect(left.filter((card) => !known.includes(card)), `${where}: no card is left of a request that the app can know to be over`).toEqual([]);
    } else {
      // Without ids of the requests only the numbers agree.
      expect(left.length, `${where}: no more cards are left than calls that run or ended without an event`).toBeLessThanOrEqual(this.of('running', 'announced').length + this.closing.length + this.silent);
    }
    for (const item of this.app.inbox.list({ sessionId: this.id, states: OPEN, kinds: ['approval'] })) {
      expect((item.payload as { hold?: { expiresAt: string } }).hold?.expiresAt, `${where}: the card shows the limit of its request`).toBe(this.app.broker.get(item.id)?.expiresAt);
    }
  }

  checkNothingLeft(): void {
    expect([this.cards(), this.reminderOpen(), this.app.broker.holdsDialog(this.id)], `${this.where()}: nothing waits`).toEqual([[], false, false]);
  }

  async event(name: string, call?: Call, extra: object = {}): Promise<void> {
    this.refused = false;
    this.log(`${this.id} ${name}${call === undefined ? '' : ` ${call.id}`}`);
    await this.send(name, call, undefined, extra);
    await this.app.pass(0);
  }

  private where(): string {
    return `${this.id}: ${this.app.log.join(', ')}`;
  }

  private log(what: string): void {
    this.app.log.push(what);
  }

  private async close(call: Call): Promise<void> {
    this.log(`close ${call.id}`);
    this.closing.push(call);
    call.client.abort();
    await this.app.pass(0);
  }

  /** The run of the call can leave its card, or the card of an equal one. */
  private blur(call: Call): void {
    call.unsure = true;
    this.silent += 1;
  }

  private over(): void {
    for (const call of this.of('running', 'announced', 'waiting', 'expired')) {
      this.silent += 1;
      this.stale.push(call);
      call.state = 'over';
    }
  }

  private ended(): void {
    this.over();
    for (const call of this.calls) call.entered = call.unsure = false;
    this.stale = [];
    this.closing = [];
    this.silent = 0;
    this.refused = false;
  }

  private send(name: string, call?: Call, signal?: AbortSignal, extra: object = {}) {
    const id = name === 'PermissionRequest' ? {} : { tool_use_id: call?.id };
    const body = { session_id: this.id, hook_event_name: name, ...extra, ...(call === undefined ? {} : { tool_name: 'Bash', tool_input: { command: name === 'PreToolUse' ? call.command : name === 'PermissionRequest' ? call.asks : call.runs }, ...id }) };
    return this.endpoint.receive({ sessionId: this.id, token: this.token, body: JSON.stringify(body), ...(signal === undefined ? {} : { signal }) });
  }
}

/** Numbers from 0 to 1 that depend on the seed alone (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function step(app: App, side: Side, order: Order): Promise<void> {
  const waiting = side.of('waiting');
  const running = side.of('running');
  const announced = side.of('announced');
  // Where another hook makes a call equal to this one, the request of that call can count for this one, and end with its run (0043 section 4.2).
  const taken = (call: Call) => Object.values(side.rewrites).includes(call.command);
  // The call asks nothing, so an equal one has the only request.
  const free = announced.filter((call) => !taken(call));
  // The terminal shows the dialogs one by one, the oldest first, also those whose request the app stopped holding.
  const dialog = side.of('waiting', 'expired')[0];
  // A click on the card of a call that had its Enter in the terminal: the CLI reads the answer no more.
  const entered = running.filter((call) => call.entered && app.broker.get(call.card)?.state === 'waiting');
  const doing = side.pick([
    'announce', 'announce', 'announce', 'pass', 'pass', 'long', 'notify', 'interrupt', 'stop', 'exit',
    ...(announced.length > 0 ? ['ask', 'ask', 'ask'] : []),
    ...(free.length > 0 ? ['free'] : []),
    ...(waiting.length > 0 ? ['allow', 'allow', 'deny', 'repeat'] : []),
    ...(entered.length > 0 ? ['late'] : []),
    ...(dialog === undefined ? [] : ['enter', 'enter', 'enter', taken(dialog) ? 'enter' : 'enter and close']),
    ...(dialog?.state === 'waiting' ? ['refuse'] : []),
    ...(running.length > 0 ? ['ran', 'ran', 'ran', 'fail'] : []),
  ]);
  switch (doing) {
    case 'announce':
      await side.announce();
      return order === 'together' ? undefined : side.ask(side.of('announced')[0]!);
    case 'ask':
      return side.ask(side.pick(announced));
    case 'free':
      side.pick(free).state = 'running';
      return;
    case 'allow':
    case 'deny':
      return side.answer(side.pick(waiting), doing);
    case 'late':
      return side.answer(side.pick(entered), side.pick(['allow', 'deny']));
    case 'enter':
    case 'enter and close':
      return side.enter(dialog!, doing === 'enter and close', side.pick([false, false, false, true]));
    case 'ran':
      return side.ran(side.pick(running));
    case 'fail':
      return side.fail(side.pick(running));
    case 'refuse':
      return side.refuse(dialog!);
    case 'repeat':
      return side.repeat(side.pick(waiting));
    case 'pass':
    case 'long': {
      const ms = doing === 'long' ? WAIT_MINUTES * 60_000 : side.pick([500, CLOSE_GRACE_MS, 300_000]);
      app.log.push(`${ms} ms`);
      return app.pass(ms);
    }
    case 'notify':
    case 'interrupt':
      return side[doing]();
    case 'stop':
    case 'exit':
      await side[doing]();
      side.checkNothingLeft();
  }
}

let app: App | undefined;
beforeEach(() => void vi.useFakeTimers({ now: Date.parse('2026-12-27T10:00:00Z') }));
afterEach(() => {
  app?.broker.dispose();
  vi.useRealTimers();
});

it.each(['named', 'together', 'unseen'] as const)('answers each request with a click of its own, keeps the card of each dialog that waits and leaves no card that the app can know to be over, in any order of two sessions (%s)', async (order) => {
  for (let seed = 1; seed <= 60; seed++) {
    app?.broker.dispose();
    const random = seeded(seed);
    app = new App(order, random, REWRITES);
    app.log.push(`seed ${seed}`);
    for (let i = 0; i < 60; i++) {
      await step(app, app.sides[random() < 0.5 ? 0 : 1]!, order);
      for (const side of app.sides) side.check();
    }
    for (const side of app.sides) {
      await side.exit();
      side.checkNothingLeft();
    }
  }
});

/** The user presses Enter on the dialog of the call, and the call runs. */
async function allowThere(side: Side, call: Call): Promise<void> {
  await side.enter(call, false);
  await side.ran(call);
}

// The cases of 0043 section 4.2. No dialog waits after any of them.
it.each<[string, (side: Side, first: Call, call: Call) => Promise<void>, Side['rewrites']?]>([
  ['failed after an Enter in the terminal', async (side, _first, call) => {
    await side.event('PreToolUse', call);
    await side.ask(call);
    await side.enter(call, false);
    side.fail(call);
  }],
  ['ran, and an equal one that was announced with it was denied on its card', async (side, first, call) => {
    for (const each of [first, call]) await side.event('PreToolUse', each);
    for (const each of [first, call]) await side.ask(each);
    await side.answer(first, 'deny');
    await allowThere(side, call);
  }],
  ['ran, and an equal one that was announced with it was refused in the terminal', async (side, first, call) => {
    for (const each of [first, call]) await side.event('PreToolUse', each);
    for (const each of [first, call]) await side.ask(each);
    await side.refuse(first);
    await allowThere(side, call);
  }],
  ['ran, and an equal one that was announced before it neither asked nor ran', async (side, first, call) => {
    for (const each of [first, call]) await side.event('PreToolUse', each);
    await side.ask(call);
    await allowThere(side, call);
  }],
  ['asked after the run of an equal one that was announced with it', async (side, first, call) => {
    for (const each of [first, call]) await side.event('PreToolUse', each);
    for (const each of [first, call]) { await side.ask(each); await allowThere(side, each); }
  }],
  ['asked again, and its PreToolUse did not reach the app', async (side, _first, call) => {
    await side.ask(call);
    await side.repeat(call);
    await allowThere(side, call);
  }],
  ['ran with an input that changed before its request and again after it', async (side, _first, call) => {
    await side.event('PreToolUse', call);
    await side.ask(call);
    await side.enter(call, false, true);
    await side.ran(call);
  }, { make: 'rtk make' }],
])('keeps the card of a call, then its reminder, until Stop when it %s', async (_what, play, rewrites = {}) => {
  app = new App('together', seeded(1), [rewrites]);
  const side = app.sides[0]!;
  const call = [side.add('make'), side.add('make')][1]!;
  await play(side, side.calls[0]!, call);
  await app.pass(CLOSE_GRACE_MS);
  expect([side.cards(), side.reminderOpen()], 'the app cannot tell that its dialog is gone').toEqual([[call.card], false]);
  const [later, signals] = [side.add('ls'), side.signals];
  await side.event('PreToolUse', later);
  await side.ask(later);
  await side.refuse(later);
  await app.pass(CLOSE_GRACE_MS);
  expect([side.cards(), side.signals], 'the refusal of a later dialog ends its card and not the wait of the session').toEqual([[call.card], signals]);
  await app.pass(WAIT_MINUTES * 60_000);
  expect([side.cards(), side.reminderOpen(), app.broker.holdsDialog(side.id)], 'the limit puts the reminder in place of the card').toEqual([[], true, true]);
  await side.stop();
  side.checkNothingLeft();
});

it('names the class of the inspector on the card of the first of two equal calls that were announced together', async () => {
  app = new App('together', seeded(1));
  const side = app.sides[0]!;
  const calls = [side.add('git push'), side.add('git push')];
  for (const call of calls) await side.event('PreToolUse', call, { agide_gate: { decision: 'ask', classId: 'git.push', mode: 'approve' } });
  for (const call of calls) await side.ask(call);
  expect(calls.map((call) => app!.inbox.get(call.card)?.message), 'the record of the inspector goes with the first request').toEqual(['Approve: git.push', 'Wants to run Bash: git push']);
});
