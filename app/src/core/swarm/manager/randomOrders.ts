import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RuntimeError } from '../runtime/types';
import { probe, swarmOf, UI } from './managerProbe';
import type { PersistentSwarmManager } from './PersistentSwarmManager';
import { CONTINUE, CRASH, flush, StepRuntime, type Proc, type StepHooks } from './stepRuntime';

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** A text that has to reach the agent. The model leaves an optional one open. */
interface Text { readonly id: string; readonly optional?: boolean }
/**
 * What the model knows of an agent. `owed`: a cut turn waits for the sentence that goes on with it. `known`: the app has seen an output of
 * the session.
 */
interface Truth { readonly name: string; owed: 'yes' | 'no' | 'maybe'; pending: Text[]; known: boolean; why: string }

export interface RandomRun { readonly faults: string[]; readonly trace: string[] }

const ENDED = ['done', 'failed', 'stopped'];

/**
 * Runs a swarm of two agents through random steps of the user, the processes, the clock and the app, and compares what the processes get with
 * a model. `texts` looks at the messages and the ends of the agents, `work` at the changes of readonly agents.
 */
export async function randomOrder(seed: number, look: 'texts' | 'work'): Promise<RandomRun> {
  const WORK = look === 'work';
  const random = rng(seed), pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const trace: string[] = [], faults: string[] = [];
  const say = (line: string) => trace.push(line);
  const fault = (line: string) => { faults.push(line); trace.push(`!! ${line}`); };
  const p = probe();
  const names = ['a', 'b'];
  const dirs = new Map<string, Set<string>>(), patches = new Map<string, Set<string>>(), written: { name: string; id: string }[] = [];
  let collects: { name: string; done: (ok: boolean) => void }[] = [], archives = 0, works = 0;
  if (WORK) {
    const prepare = p.plain.prepare.getMockImplementation()!;
    p.plain.prepare.mockImplementation(async (request, previews, planned) => {
      const prepared = await prepare(request, previews, planned), own = request.ownPatch === undefined ? undefined : patches.get(request.ownPatch);
      if (own !== undefined && own.size > 0 && random() < 0.4) {
        const archivedPatch = join(p.root, `${request.name}.earlier.patch-${++archives}`);
        writeFileSync(archivedPatch, '');
        patches.set(archivedPatch, new Set(own)); dirs.set(prepared.cwd, new Set());
        return { ...prepared, archivedPatch };
      }
      dirs.set(prepared.cwd, new Set(own));
      return prepared;
    });
    p.plain.collect.mockImplementation((swarmId: string, name: string, ...rest: unknown[]) => new Promise((resolve, reject) => {
      const cwd = rest[0] as string;
      collects.push({ name, done: (ok) => {
        const now = dirs.get(cwd);
        if (!ok || now === undefined) { reject(new Error('collect failed')); return; }
        patches.set(p.plain.patchPath(swarmId, name), new Set(now));
        resolve({ commits: [], numstat: [...now].map((path) => ({ path, added: 1, removed: 0 })), patch: '', patchFile: '', notCollected: [] });
      } });
    }));
    const remove = p.plain.removeReadonly.getMockImplementation()!;
    p.plain.removeReadonly.mockImplementation(async (repo, cwd) => { dirs.delete(cwd); say(`   (removed the directory ${cwd.slice(-4)})`); await remove(repo, cwd); });
  }

  const truth = new Map<string, Truth>(names.map((name) => [name, { name, owed: 'no', pending: [], known: false, why: '' }]));
  const byName = (proc: Proc) => truth.get(proc.spec.title)!;
  const owe = (t: Truth, owed: Truth['owed'], why: string) => { t.owed = owed; t.why = why; };
  /** A process takes a text: it holds what waits, in order. */
  const deliver = (t: Truth, text: string, how: string) => {
    if (WORK) return;
    let parts = text.split('\n\n').filter((part) => part !== CRASH);
    if (how === 'resume' && parts[0]?.startsWith('PROMPT')) { fault(`${t.name}: a resumed session gets its prompt again; owed=${t.owed} (${t.why})`); parts = []; }
    for (const part of parts) {
      while (t.pending[0]?.optional === true && t.pending[0].id !== part) t.pending.shift();
      const next = t.pending[0];
      if (next?.id === part) t.pending.shift();
      else fault(`${t.name}: ${how} gives "${part}", expected ${next === undefined ? 'nothing' : `"${next.id}"`} (${t.why})`);
    }
    // A text that came during the start follows it.
    if (how === 'send') for (const left of t.pending.filter((x) => x.optional !== true)) fault(`${t.name}: ${how} leaves "${left.id}" (${t.why})`);
  };

  let app: PersistentSwarmManager, id = '', quitting: { done: boolean } | undefined, texts = 0;
  const viewOf = (name: string) => app.status(id, UI).agents.find((x) => x.name === name)!;
  const hooks: StepHooks = {
    taken: (proc) => {
      const t = byName(proc);
      if (proc.resumed) {
        if (!t.known) fault(`${t.name}: a session that wrote nothing is resumed`);
        deliver(t, proc.spec.firstMessage, 'resume');
      } else {
        t.known = proc.phase === 'started' && runtime.heard;
        owe(t, 'no', 'a new session');
        if (!proc.spec.firstMessage.startsWith(`PROMPT-${t.name}`)) fault(`${t.name}: launch without the prompt`);
      }
    },
    sent: (proc, text) => deliver(byName(proc), text, 'send'),
    result: (proc, { interrupted, ok, next }) => {
      const t = byName(proc), { heard } = runtime, state = viewOf(t.name).state;
      if (interrupted) {
        if (state === 'running' && next !== undefined) owe(t, 'no', 'a text took the place of the turn');
        else if (state === 'running' && heard && !proc.endRequested && app.status(id, UI).state === 'running') { t.pending.push({ id: CONTINUE }); owe(t, 'no', 'cut without a pause'); }
        // Or a text of the pause follows a turn that the resume had left whole. An earlier resume can have queued the sentence behind the turn.
        else owe(t, [next, ...proc.queue].some((text) => text?.includes(CONTINUE)) ? 'maybe' : 'yes', 'interrupted result');
      } else if (!ok) owe(t, 'maybe', 'error result');
      if (interrupted || !ok) return;
      if (!heard) owe(t, 'maybe', 'a good result that the app did not hear');
      else if (next === undefined && t.owed === 'no') owe(t, 'no', 'good result');
    },
    gone: (proc) => {
      const t = byName(proc);
      // The end of its process fails a running agent, or a text that waits starts it again and takes the place of the turn.
      if (proc.returned && proc.turnOpen) owe(t, t.known && viewOf(t.name).state === 'interrupted' ? 'yes' : 'no', 'exit in a turn');
    },
  };
  let runtime = new StepRuntime(hooks);
  app = p.next({ runtime });
  await p.manager.shutdown();
  const quiet = (work: Promise<unknown>, label: string) => void work.then(() => say(`   (${label} answered)`), (e: Error) => say(`   (${label} refused: ${e.message})`));
  quiet(app.start({ definition: swarmOf(names.map((name) => ({ name, prompt: `PROMPT-${name}`, workspace: WORK ? 'readonly' : 'scratch' }))) }, UI), 'start');
  await flush();
  id = app.list({}, UI)[0]!.id;

  const restart = async (how: string) => {
    runtime.crash();
    for (const proc of runtime.procs.values()) if (proc.returned && proc.turnOpen) owe(byName(proc), 'yes', `${how} in a turn`);
    // Its row is a queued one, and the next start gives it the prompt.
    for (const t of truth.values()) if (!t.known) owe(t, 'no', 'no session');
    collects = [];
    runtime = new StepRuntime(hooks);
    app = p.next({ runtime });
    quitting = undefined;
    await flush();
  };
  const crash = async (label: string) => { say(label); p.killRows(); await restart('crash'); };

  const processStep = async (): Promise<boolean> => {
    const options: [string, () => void][] = [];
    for (const one of collects) options.push([`collected ${one.name}`, () => { collects = collects.filter((x) => x !== one); one.done(random() < 0.9); }]);
    for (const proc of runtime.procs.values()) {
      const n = proc.spec.title;
      const output = () => { runtime.output(proc); if (runtime.heard) byName(proc).known = true; };
      if (proc.phase === 'creating') {
        options.push([`spawn ${n}`, () => runtime.spawn(proc)]);
        if (WORK && random() < 0.2) options.push([`no process ${n}`, () => { runtime.procs.delete(proc.spec.sessionId); proc.fail(new RuntimeError('spawn', 'cannot start')); }]);
      } else if (proc.phase === 'silent') {
        options.push([`output ${n}`, output], [`output and ok ${n}`, () => { output(); runtime.finish(proc, true); }]);
        if (!proc.returned) options.push([`start timeout ${n}`, () => runtime.timeout(proc)]);
        if (proc.interruptSent) options.push([`output and cut ${n}`, () => { output(); runtime.finish(proc, false); }]);
        if (proc.endRequested) options.push([`silent exit ${n}`, () => runtime.exit(proc)]);
      } else {
        if (WORK && proc.turnOpen) options.push([`write ${n}`, () => { const work = `w${++works}`; dirs.get(proc.spec.cwd)?.add(work); written.push({ name: n, id: work }); }]);
        if (proc.turnOpen) options.push([`ok ${n}`, () => runtime.finish(proc, true)]);
        if (proc.turnOpen && proc.interruptSent) options.push([`cut ${n}`, () => runtime.finish(proc, false)], [`cut ${n}`, () => runtime.finish(proc, false)]);
        if (proc.closing || (proc.endRequested && random() < 0.2)) options.push([`exit ${n}`, () => runtime.exit(proc)]);
      }
      if (proc.phase !== 'creating' && random() < 0.05) options.push([`dies ${n}`, () => runtime.exit(proc)]);
      if (proc.waiters.length > 0 && random() < 0.2) options.push([`interrupt given up ${n}`, () => runtime.giveUpInterrupt(proc)]);
    }
    if (options.length === 0) return false;
    const [label, act] = pick(options);
    say(label); act(); await flush();
    return true;
  };
  const resumeGroup = async (label: string) => {
    say(label);
    for (const name of names) {
      const t = truth.get(name)!, view = viewOf(name);
      if (view.state !== 'interrupted') continue;
      const proc = view.sessionId === undefined ? undefined : runtime.procs.get(view.sessionId);
      // A turn that the process has begun is cut by the pause. A start in progress is left whole.
      if (proc !== undefined && proc.returned && proc.turnOpen && t.owed === 'no') owe(t, 'yes', 'a pause in a turn');
      if (proc === undefined || proc.returned) {
        if (t.owed !== 'no') t.pending.push(t.owed === 'maybe' ? { id: CONTINUE, optional: true } : { id: CONTINUE });
        owe(t, 'no', `${t.why}, resumed`);
      }
    }
    quiet(app.send(id, {}, UI), 'resume');
    await flush();
  };
  const message = async (name: string) => {
    const t = truth.get(name)!, view = viewOf(name), waits = app.status(id, UI).state === 'paused' && !ENDED.includes(view.state), text = `T${++texts}`, now = random() < 0.3;
    say(`message ${name}${now ? ' now' : ''}`);
    const before = [...t.pending];
    t.pending.push({ id: text });
    let refused = false;
    app.send(id, { agent: name, message: text, now }, UI).catch(() => { refused = true; });
    await flush();
    if (refused) { t.pending = before.concat(t.pending.filter((x) => x.id !== text && !before.includes(x))); say(`   refused ${text}`); return; }
    if (!waits) owe(t, 'no', `${t.why}, message`);
  };
  const stop = async (name: string) => {
    say(`stop ${name}`);
    quiet(app.stop(id, { agent: name }, UI), `stop ${name}`);
    await flush();
  };

  const steps = (WORK ? 40 : 14) + Math.floor(random() * (WORK ? 60 : 30));
  for (let step = 0; step < steps && (WORK || faults.length === 0); step += 1) {
    const state = app.status(id, UI).state;
    const roll = random();
    if (quitting !== undefined) {
      // The processes go on after the manager has closed, until the app has gone.
      if (quitting.done) { if (random() >= 0.6 || !(await processStep())) { say('restart after quit'); await restart('quit'); } continue; }
      if (roll < 0.8 && (await processStep())) continue;
      say('clock 3 s'); p.clock.advance(3_000); await flush();
      if (!quitting.done && random() < 0.15) await crash('killed in the quit');
      continue;
    }
    if (roll < 0.5) await processStep();
    else if (roll < 0.62) { if (state === 'running') { say('pause'); quiet(app.interrupt(id, {}, UI), 'pause'); await flush(); } }
    else if (roll < 0.66) { const n = pick(names); say(`pause ${n}`); quiet(app.interrupt(id, { agent: n }, UI), `pause ${n}`); await flush(); }
    else if (roll < 0.76) { if (names.some((n) => viewOf(n).state === 'interrupted') || state === 'paused') await resumeGroup('resume'); }
    else if (roll < 0.86) await message(pick(names));
    else if (WORK && roll < 0.88) await stop(pick(names));
    else if (roll < 0.9) { say('keep timer'); p.clock.advance(301_000); await flush(); }
    else if (roll < 0.95) { say('quit'); const mine = { done: false }; quitting = mine; void app.shutdown().then(() => { mine.done = true; }); await flush(); }
    else await crash('crash');
    say(`   ${app.status(id, UI).state} ${names.map((n) => { const v = viewOf(n), t = truth.get(n)!; return `${n}=${v.state} owed=${t.owed} waits=[${t.pending.map((x) => x.id.slice(0, 8) + (x.optional === true ? '?' : '')).join()}] turn=${String(p.meta(n)['turn'])}`; }).join(' | ')}`);
  }

  // Let everything end, and look for a text that waits for ever and for a cut turn that nothing goes on with.
  const over = () => WORK || faults.length === 0;
  if (over()) {
    for (let i = 0; i < 40 && quitting !== undefined; i += 1) { if (quitting.done) { say('restart'); await restart('quit'); break; } if (!(await processStep())) { p.clock.advance(3_000); await flush(); } }
    for (let round = 0; round < 3; round += 1) {
      for (const n of names) if (round > 0 && viewOf(n).state === 'interrupted') fault(`${n}: the resume of the swarm leaves the agent interrupted`);
      if (app.status(id, UI).state === 'paused' || names.some((n) => viewOf(n).state === 'interrupted')) await resumeGroup('last resume');
      for (let i = 0; i < 80 && over(); i += 1) if (!(await processStep())) break;
      if (names.every((n) => ENDED.includes(viewOf(n).state))) break;
    }
  }
  if (WORK) {
    faults.length = 0;
    const swarm = app.status(id, UI);
    for (const name of names) {
      const meta = p.meta(name) as { archivedPatches?: string[]; collectError?: string }, cwd = p.row(name).cwd;
      const kept = new Set([...(patches.get(p.plain.patchPath(id, name)) ?? []), ...(cwd === null ? [] : (dirs.get(cwd) ?? [])), ...(meta.archivedPatches ?? []).flatMap((x) => [...(patches.get(x) ?? [])])]);
      const lost = written.filter((x) => x.name === name && !kept.has(x.id)).map((x) => x.id);
      if (lost.length > 0) fault(`${name}: work is lost: ${lost.join(',')} (${viewOf(name).state}, swarm ${swarm.state})`);
      const warned = swarm.warnings.some((w) => w.startsWith(`${name} changed files in a readonly`));
      if (swarm.state === 'done' && kept.size > 0 && !warned && meta.collectError === undefined) fault(`${name}: changes without a warning`);
      if (kept.size === 0 && warned) fault(`${name}: a warning without changes`);
      if (meta.collectError === 'the workspace is gone') fault(`${name}: ends without a workspace and a result (${kept.size} changes kept)`);
      if ((meta.archivedPatches ?? []).some((x) => patches.get(x)?.size === 0)) fault(`${name}: an empty patch is archived as a conflict`);
    }
    if (quitting === undefined) {
      for (let i = 0; i < 60; i += 1) if (!(await processStep())) break;
      if (app.slotsHeld() !== 0) fault(`slots held at the end: ${app.slotsHeld()}`);
      let report: { removed: boolean } | undefined, error = '';
      void app.remove(id, { discardUncollected: names.map((n) => p.row(n).cwd ?? '') }, UI).then((r) => { report = r; }, (e: Error) => { error = e.message; });
      for (let i = 0; i < 30 && report === undefined && error === ''; i += 1) { await flush(); await processStep(); }
      if (report?.removed !== true) fault(`the removal gives ${report === undefined ? error || 'no answer' : 'removed: false'}`);
      else if (dirs.size > 0) fault(`directories stay after the removal: ${dirs.size}`);
    }
  } else if (faults.length === 0) {
    for (const name of names) {
      const t = truth.get(name)!, { state } = viewOf(name);
      if (state !== 'done' && state !== 'failed') fault(`${name}: ends ${state} (${t.why})`);
      if (state === 'done' && t.owed === 'yes') fault(`${name}: ends done with a cut turn (${t.why})`);
      // A failed agent keeps the text for its next start.
      const waits = state === 'failed' ? (p.row(name).resume_message ?? '') : '';
      for (const left of t.pending.filter((x) => x.optional !== true && !waits.includes(x.id))) fault(`${name}: "${left.id}" was never delivered; ${state} (${t.why})`);
    }
  }
  // Nothing may hold the clean-up of the rig.
  for (let i = 0; i < 60; i += 1) if (!(await processStep())) break;
  quiet(app.shutdown(), 'end');
  for (let i = 0; i < 60; i += 1) { await flush(); if (!(await processStep())) p.clock.advance(3_000); }
  return { faults, trace };
}
