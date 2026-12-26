import { describe, expect, it, vi } from 'vitest';
import type { SwarmId } from '../types';
import { hold, probe, settled, swarmOf, UI, type ManagerProbe } from './managerProbe';

const agent = (prompt: string, extra: object = {}) => ({ name: 'a', prompt, workspace: 'scratch', ...extra });

/** What the processes got, in order: the first message of each and the messages after it. */
function deliveries(p: ManagerProbe): string[] {
  const log: string[] = [];
  const send = p.runtime.send.bind(p.runtime);
  vi.spyOn(p.runtime, 'send').mockImplementation((id, text, options) => {
    send(id, text, options);
    log.push(text);
  });
  const take = (method: 'launch' | 'resume') => {
    const start = p.runtime[method].bind(p.runtime);
    vi.spyOn(p.runtime, method).mockImplementation((spec) => (log.push(spec.firstMessage), start(spec)));
  };
  take('launch');
  take('resume');
  return log;
}

describe('a message to one agent of a paused swarm', () => {
  const started = async (p: ManagerProbe): Promise<SwarmId> => {
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent('/sleep 10000')], { budget: { usdTotal: 5, wallClockMinutes: 60 } }) }, UI);
    await p.manager.interrupt(swarmId, {}, UI);
    return swarmId;
  };

  it('waits for the resume while the process is kept', async () => {
    const p = probe(), id = await started(p), log = deliveries(p);
    await p.manager.send(id, { agent: 'a', message: '/text mine', now: true }, UI);
    p.clock.advance(60_000);
    await settled();
    expect(log, 'the process gets nothing').toEqual([]);
    expect(p.view(id), 'the pause holds').toEqual({ a: 'interrupted pause' });
    await p.manager.send(id, { message: '/text all' }, UI);
    expect(log, 'one message, the waiting text first').toEqual(['/text mine\n\n/text all']);
  });

  it('waits for the resume after the process has gone', async () => {
    const p = probe(), id = await started(p), log = deliveries(p);
    p.clock.advance(300_000);
    await settled();
    expect(p.runtime.isLive(p.row('a').session_id!), 'the kept process has ended').toBe(false);
    await p.manager.send(id, { agent: 'a', message: '/text mine' }, UI);
    await p.manager.send(id, { agent: 'a', message: '/text more' }, UI);
    expect(p.view(id), 'the pause holds').toEqual({ a: 'interrupted pause' });
    await p.manager.send(id, { message: '/text all' }, UI);
    expect(log, 'one start with all texts in order').toEqual(['/text mine\n\n/text more\n\n/text all']);
  });

  it('waits for the resume when the pause came during the first start', async () => {
    const p = probe(), step = hold(), log = deliveries(p);
    const prepare = p.plain.prepare.getMockImplementation()!;
    p.plain.prepare.mockImplementationOnce(async (...args) => (await step.arrive(), prepare(...args)));
    const starting = p.manager.start({ definition: swarmOf([agent('/text prompt')]) }, UI);
    await step.reached;
    const id = p.manager.list({}, UI)[0]!.id;
    await p.manager.interrupt(id, {}, UI);
    const sending = p.manager.send(id, { agent: 'a', message: '/text mine' }, UI);
    step.release();
    await Promise.all([starting, sending]);
    expect(log, 'no process starts').toEqual([]);
    expect(p.view(id), 'the pause holds').toEqual({ a: 'interrupted pause' });
    await p.manager.send(id, { message: '/text all' }, UI);
    expect(log.map((text) => text.split('\n')[0]), 'the prompt starts the process').toEqual(['/text prompt', '/text mine']);
    expect(log[1], 'the texts follow as one message').toBe('/text mine\n\n/text all');
  });

  it('waits for the resume after a crash, behind the note on the crash', async () => {
    const p = probe();
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent('/sleep 10000')]) }, UI);
    await p.crash();
    await p.next().send(swarmId, { agent: 'a', message: '/text mine' }, UI);
    await p.crash();
    const next = p.next(), log = deliveries(p);
    expect(p.view(swarmId), 'the agent waits').toEqual({ a: 'interrupted crash' });
    await next.send(swarmId, { message: '/text all' }, UI);
    expect(log, 'the note, then the texts in order').toEqual([expect.stringMatching(/^Agide was closed during your last turn\..*\n\n\/text mine\n\n\/text all$/)]);
  });
});

describe('an agent that finishes while it is paused', () => {
  const textOf = async (p: ManagerProbe, id: SwarmId) => (await p.manager.results(id, {}, UI)).agents[0]!.text;
  /** An agent that waits for an answer; `finish` gives it, and the turn ends with the text. */
  const almostDone = async (p: ManagerProbe) => {
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent('/tool Read {}\n/text the answer')]) }, UI);
    const { requestId } = p.manager.status(swarmId, UI).agents[0]!.openApprovals[0]!;
    return { id: swarmId, finish: () => p.manager.answerApproval(swarmId, 'a', requestId, 'allow') };
  };

  it('keeps its answer when the swarm resumes before the exit of its process, and goes on for a message', async () => {
    for (const message of [undefined, '/text more']) {
      const p = probe(), { id, finish } = await almostDone(p), log = deliveries(p);
      p.runtime.holdExits = true;
      finish();
      await settled();
      await p.manager.interrupt(id, {}, UI);
      expect(p.view(id), 'the process has not exited').toEqual({ a: 'interrupted pause' });
      await p.manager.send(id, message === undefined ? {} : { message }, UI);
      p.runtime.finishExit(p.row('a').session_id!);
      p.runtime.holdExits = false;
      await vi.waitFor(() => expect(p.view(id), 'the agent ends').toEqual({ a: 'done' }));
      expect(log, 'the process gets no text of the app').toEqual(message === undefined ? [] : [message]);
      expect(await textOf(p, id), 'the text of the last turn').toBe(message === undefined ? 'the answer' : 'more');
    }
  });

  it('keeps a text that came for it alone before the exit of its process', async () => {
    const p = probe(), { id, finish } = await almostDone(p), log = deliveries(p);
    p.runtime.holdExits = true;
    finish();
    await settled();
    await p.manager.interrupt(id, {}, UI);
    await p.manager.send(id, { agent: 'a', message: '/text mine' }, UI);
    p.runtime.finishExit(p.row('a').session_id!);
    p.runtime.holdExits = false;
    await settled();
    expect(p.view(id), 'the pause holds after the exit').toEqual({ a: 'interrupted pause' });
    await p.manager.send(id, { message: '/text all' }, UI);
    expect(log, 'the texts go out at the resume').toEqual(['/text mine\n\n/text all']);
  });

  it('ends as done when its turn ends before the interrupt reaches it, whether or not the interrupt is answered', async () => {
    for (const answered of [true, false]) {
      const p = probe(), { id, finish } = await almostDone(p), step = hold();
      vi.spyOn(p.runtime, 'interrupt').mockImplementationOnce(async () => {
        await step.arrive();
        if (!answered) throw new Error('the CLI did not answer');
      });
      const pausing = p.manager.interrupt(id, {}, UI);
      await step.reached;
      finish();
      await settled();
      step.release();
      await pausing;
      await settled();
      expect(p.view(id), 'the turn was the last one').toEqual({ a: 'done' });
      expect(p.manager.status(id, UI).state, 'the swarm ends with it').toBe('done');
      expect(await textOf(p, id), 'the answer stays').toBe('the answer');
    }
  });

  it('keeps the pause when the interrupt ended the turn and was not answered', async () => {
    const p = probe(), { id } = await almostDone(p);
    const interrupt = p.runtime.interrupt.bind(p.runtime);
    vi.spyOn(p.runtime, 'interrupt').mockImplementationOnce(async (session) => (await interrupt(session), Promise.reject(new Error('the CLI did not answer'))));
    await p.manager.interrupt(id, {}, UI);
    expect(p.view(id), 'the turn is over').toEqual({ a: 'interrupted pause' });
    p.clock.advance(300_000);
    await settled();
    expect(p.runtime.isLive(p.row('a').session_id!), 'the idle process ends after its time').toBe(false);
  });

  it('goes back to its turn when the interrupt fails during it', async () => {
    const p = probe(), { id } = await almostDone(p);
    vi.spyOn(p.runtime, 'interrupt').mockRejectedValueOnce(new Error('the CLI did not answer'));
    await expect(p.manager.interrupt(id, {}, UI), 'the caller hears of it').rejects.toThrow('did not answer');
    expect(p.view(id), 'the agent still waits for the user').toEqual({ a: 'waiting' });
  });

  it('waits with its text when one came during the pause', async () => {
    const p = probe(), { id, finish } = await almostDone(p), step = hold(), log = deliveries(p);
    vi.spyOn(p.runtime, 'interrupt').mockImplementationOnce(() => step.arrive());
    const pausing = p.manager.interrupt(id, {}, UI);
    await step.reached;
    await p.manager.send(id, { agent: 'a', message: '/text mine' }, UI);
    finish();
    await settled();
    step.release();
    await pausing;
    expect(p.view(id), 'the pause holds').toEqual({ a: 'interrupted pause' });
    await p.manager.send(id, { message: '/text all' }, UI);
    expect(log, 'the texts go out at the resume').toEqual(['/text mine\n\n/text all']);
  });
});

for (const how of ['pause', 'agent', 'rate limit'])
  it(`keeps a cut task unfinished after a queued text and a ${how}`, async () => {
    const p = probe();
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent('/sleep 10000\n/text task'), { name: 'dependent', prompt: '/text review', workspace: 'scratch', stage: 1, dependsOn: ['a'] }]) }, UI);
    await p.manager.send(swarmId, { agent: 'a', message: '/text queued' }, UI);
    if (how === 'rate limit') (p.runtime as unknown as { emit(event: unknown): void }).emit({ type: 'rate_limit', sessionId: p.row('a').session_id, info: { status: 'rejected' } });
    else await p.manager.interrupt(swarmId, how === 'agent' ? { agent: 'a' } : {}, UI);
    await settled();
    expect(p.row('a').state, 'the queued text cannot complete the cut task').toBe('interrupted');
    expect(p.starts('dependent'), 'the dependent waits for task completion').toEqual([]);
    const send = vi.spyOn(p.runtime, 'send');
    await p.manager.send(swarmId, {}, UI);
    await vi.waitFor(() => expect(p.row('dependent').state, 'the dependent runs after resume').toBe('done'));
    expect(send.mock.calls.some(([, text]) => text === 'Continue where you stopped.'), 'resume continues the cut task').toBe(true);
  });
