import { onTestFinished } from 'vitest';
import { RuntimeError, type AgentLaunchSpec, type AgentRuntime, type RuntimeEvent } from '../runtime/types';
import { probe, swarmOf, UI } from './managerProbe';

export const CONTINUE = 'Continue where you stopped.';
export const CRASH = 'Agide was closed during your last turn. Check the state of your working directory before you continue.';

/** Lets everything run that waits on settled promises and file calls; no time passes. */
export const flush = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

interface Waiter { resolve: () => void; reject: (error: Error) => void }

/** `creating`: no process exists. `silent`: the process has its message and has written nothing. */
export interface Proc {
  readonly spec: AgentLaunchSpec;
  readonly resumed: boolean;
  phase: 'creating' | 'silent' | 'started';
  /** The start has returned; without an output that is the start timeout. */
  returned: boolean;
  turnOpen: boolean;
  interruptSent: boolean;
  endRequested: boolean;
  closing: boolean;
  queue: string[];
  waiters: Waiter[];
  exited: (() => void)[];
  ready: () => void;
  fail: (error: Error) => void;
}

export interface StepHooks {
  /** The manager can know that the process has its first message. */
  taken?(proc: Proc): void;
  sent?(proc: Proc, text: string): void;
  /** `next` is the queued text whose turn begins. */
  result?(proc: Proc, result: { interrupted: boolean; ok: boolean; next: string | undefined }): void;
  gone?(proc: Proc): void;
}

/** The semantics of StreamAgentRuntime, with every step of a process taken by the test. */
export class StepRuntime implements AgentRuntime {
  readonly procs = new Map<string, Proc>();
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  constructor(private readonly hooks: StepHooks = {}) {}

  private begin(spec: AgentLaunchSpec, resumed: boolean): Promise<void> {
    return new Promise((ready, fail) => this.procs.set(spec.sessionId, { spec, resumed, phase: 'creating', returned: false, turnOpen: false, interruptSent: false, endRequested: false, closing: false, queue: [], waiters: [], exited: [], ready, fail }));
  }
  launch(spec: AgentLaunchSpec) { return this.begin(spec, false); }
  resume(spec: AgentLaunchSpec) { return this.begin(spec, true); }
  private live(id: string): Proc | undefined { const proc = this.procs.get(id); return proc?.phase === 'creating' ? undefined : proc; }
  private need(id: string): Proc { const proc = this.live(id); if (proc === undefined) throw new RuntimeError('not_running', 'no process'); return proc; }
  send(id: string, text: string, options: { readonly now?: boolean } = {}) {
    const proc = this.need(id);
    if (proc.closing) throw new RuntimeError('not_running', 'closed');
    if (options.now === true && proc.turnOpen) {
      proc.queue.unshift(text);
      proc.interruptSent = true;
    } else proc.queue.push(text);
    this.hooks.sent?.(proc, text);
    this.pump(proc);
  }
  answer() {}
  async interrupt(id: string) {
    const proc = this.need(id);
    if (!proc.turnOpen) return;
    proc.interruptSent = true;
    await new Promise<void>((resolve, reject) => proc.waiters.push({ resolve, reject }));
  }
  async end(id: string) {
    const proc = this.need(id);
    proc.endRequested = true;
    if (!proc.turnOpen && proc.queue.length === 0) proc.closing = true;
    await new Promise<void>((resolve) => proc.exited.push(resolve));
  }
  async stop(id: string) {
    const proc = this.live(id);
    if (proc === undefined) return;
    proc.endRequested = true;
    proc.queue.length = 0;
    if (proc.turnOpen) proc.interruptSent = true;
    else proc.closing = true;
    await new Promise<void>((resolve) => proc.exited.push(resolve));
  }
  control(): Promise<Record<string, unknown>> { return new Promise(() => undefined); }
  isLive(id: string) { return this.live(id) !== undefined; }
  isBusy(id: string) { const proc = this.live(id); return proc !== undefined && (proc.turnOpen || proc.queue.length > 0); }
  subscribe(listener: (event: RuntimeEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async dispose() {}
  private emit(event: RuntimeEvent) { for (const listener of [...this.listeners]) listener(event); }
  private pump(proc: Proc): string | undefined {
    if (proc.turnOpen) return undefined;
    const next = proc.queue.shift();
    proc.turnOpen = next !== undefined;
    return next;
  }

  /** False after the end of the app and after a crash. */
  get heard() { return this.listeners.size > 0; }
  crash() { this.listeners.clear(); }

  // The steps of a process.

  spawn(proc: Proc) { proc.phase = 'silent'; proc.turnOpen = true; }
  private startReturns(proc: Proc) {
    if (proc.returned) return;
    proc.returned = true;
    this.hooks.taken?.(proc);
    proc.ready();
  }
  /** The process has written nothing within the start timeout. */
  timeout(proc: Proc) { this.startReturns(proc); }
  output(proc: Proc) {
    proc.phase = 'started';
    this.emit({ type: 'started', sessionId: proc.spec.sessionId, pid: 7, resumed: proc.resumed });
    this.startReturns(proc);
  }
  finish(proc: Proc, ok: boolean, totalCostUsd = 0) {
    const interrupted = proc.interruptSent && !ok;
    proc.interruptSent = false;
    proc.turnOpen = false;
    const next = this.pump(proc);
    if (!proc.turnOpen && proc.endRequested) proc.closing = true;
    this.hooks.result?.(proc, { interrupted, ok, next });
    this.emit({ type: 'result', sessionId: proc.spec.sessionId, result: { subtype: ok ? 'success' : 'error_during_execution', isError: !ok, terminalReason: ok ? 'completed' : 'x', totalCostUsd, numTurns: 1, text: 'r', errors: [], permissionDenials: [], interrupted } });
    for (const waiter of proc.waiters.splice(0)) waiter.resolve();
  }
  /** The CLI has not answered the interrupt in time; it can still end the turn. */
  giveUpInterrupt(proc: Proc) { for (const waiter of proc.waiters.splice(0)) waiter.reject(new RuntimeError('timeout', 'the turn did not end after the interrupt')); }
  exit(proc: Proc) {
    this.hooks.gone?.(proc);
    this.procs.delete(proc.spec.sessionId);
    if (!proc.returned) proc.fail(new RuntimeError('spawn', 'exited before it wrote an event'));
    else {
      proc.turnOpen = false;
      proc.queue.length = 0;
      this.emit({ type: 'exited', sessionId: proc.spec.sessionId, code: 0, signal: null, byApp: proc.endRequested });
    }
    for (const waiter of proc.waiters.splice(0)) waiter.resolve();
    for (const done of proc.exited.splice(0)) done();
  }
}

/** A swarm of one agent `a` whose process takes each step when the test says so. */
export async function ordered(agents: readonly object[] = [{ name: 'a', prompt: 'PROMPT', workspace: 'scratch' }]) {
  const p = probe();
  /** Every message that a process took, in order. */
  const messages: string[] = [];
  const make = () => new StepRuntime({ taken: (proc) => messages.push(proc.spec.firstMessage), sent: (_proc, text) => messages.push(text) });
  let runtime = make();
  let app = p.next({ runtime });
  void app.start({ definition: swarmOf(agents) }, UI).catch(() => undefined);
  await flush();
  const id = app.list({}, UI)[0]!.id;
  const x = {
    p, messages, id,
    runtime: () => runtime,
    app: () => app,
    proc: (name = 'a') => [...runtime.procs.values()].find((proc) => proc.spec.title === name)!,
    row: (name = 'a') => ({ state: p.row(name).state, text: p.row(name).resume_message, turn: p.meta(name)['turn'] }),
    spawn: async () => { runtime.spawn(x.proc()); await flush(); },
    output: async () => { if (x.proc().phase === 'creating') runtime.spawn(x.proc()); runtime.output(x.proc()); await flush(); },
    timeout: async () => { runtime.timeout(x.proc()); await flush(); },
    /** The turn ends, well or by the interrupt, and the process stays. */
    result: async (ok: boolean) => { runtime.finish(x.proc(), ok); await flush(); },
    /** The first output and the result come in one chunk of the stream. */
    outputAndResult: async (ok: boolean) => { const proc = x.proc(); runtime.output(proc); runtime.finish(proc, ok); await flush(); },
    exit: async () => { runtime.exit(x.proc()); await flush(); },
    /** The agent does its first task and ends. */
    done: async () => { await x.output(); await x.result(true); await x.exit(); },
    message: async (text: string) => { void app.send(id, { agent: 'a', message: text }, UI); await flush(); },
    pause: async () => { void app.interrupt(id, {}, UI).catch(() => undefined); await flush(); },
    resume: async () => { void app.send(id, {}, UI); await flush(); },
    /** The app closes; `during` runs while it waits for the processes. */
    quit: async (during: () => Promise<void> = async () => undefined) => {
      const quit = app.shutdown();
      await flush();
      await during();
      p.clock.advance(6_000);
      await quit;
    },
    /** The next run of the app, after a quit or as after a crash. */
    restart: async () => { p.killRows(); runtime.crash(); runtime = make(); app = p.next({ runtime }); await flush(); },
    /** Restart and resume, and what the process of the agent then gets. */
    next: async () => {
      await x.restart();
      const state = p.row('a').state, before = messages.length;
      await x.resume();
      if (runtime.procs.size > 0) await x.output();
      return { state, got: messages.slice(before) };
    },
  };
  // A process that stays would hold the clean-up of the rig.
  onTestFinished(async () => {
    for (let i = 0; i < 20 && runtime.procs.size > 0; i += 1)
      for (const proc of [...runtime.procs.values()]) {
        if (proc.phase === 'creating') runtime.spawn(proc);
        if (proc.phase === 'silent') runtime.output(proc);
        await flush();
        if (proc.turnOpen) runtime.finish(proc, true);
        await flush();
        runtime.exit(proc);
        await flush();
      }
  });
  return x;
}
