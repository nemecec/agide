import { describe, expect, it, vi } from 'vitest';
vi.mock('node:child_process', () => ({ execFileSync: vi.fn(() => { throw new Error('process forbidden'); }), execFile: vi.fn(() => { throw new Error('process forbidden'); }) }));
import { UI } from './managerProbe';
import { CONTINUE, CRASH, flush, ordered } from './stepRuntime';

const MINE = 'user message';
const TWO = [{ name: 'a', prompt: 'PROMPT', workspace: 'scratch' }, { name: 'b', prompt: 'SECOND', workspace: 'scratch', dependsOn: ['a'] }];
type Ordered = Awaited<ReturnType<typeof ordered>>;
/** The agent has done its first task, and the process of the message has it and has written nothing. */
async function silentMessage(): Promise<Ordered> {
  const x = await ordered();
  await x.done();
  await x.message(MINE);
  await x.spawn();
  return x;
}

describe('a process that writes nothing within the start timeout has its message', () => {
  it('goes on after a quit', async () => {
    const x = await silentMessage();
    await x.timeout();
    await x.quit(x.exit);
    expect(await x.next(), 'the sentence alone, no prompt and no second message').toEqual({ state: 'interrupted', got: [CONTINUE] });
  });

  it('goes on after a pause and a crash', async () => {
    const x = await silentMessage();
    await x.timeout();
    await x.pause();
    expect(await x.next(), 'the sentence alone').toEqual({ state: 'interrupted', got: [CONTINUE] });
  });

  it('goes on behind the text that came with a pause, after a crash', async () => {
    const x = await silentMessage();
    await x.timeout();
    await x.pause();
    await x.message('more');
    expect(await x.next(), 'the text, then the sentence for the turn that was cut').toEqual({ state: 'interrupted', got: [`more\n\n${CONTINUE}`] });
  });

  it('goes on after a crash, behind the note on the crash', async () => {
    const x = await silentMessage();
    await x.timeout();
    expect(await x.next(), 'the note, then the sentence').toEqual({ state: 'interrupted', got: [`${CRASH}\n\n${CONTINUE}`] });
  });

  it('starts afresh with the prompt when its first process ends without an output under a pause', async () => {
    const x = await ordered();
    await x.spawn();
    await x.timeout();
    const first = x.proc().spec.sessionId;
    await x.pause();
    await x.exit();
    await x.resume();
    expect(x.proc().resumed, 'no session exists that a process could resume').toBe(false);
    expect(x.proc().spec.sessionId, 'the next start makes a session of its own').not.toBe(first);
    await x.output();
    expect(x.messages.map((text) => text.split('\n')[0]), 'the prompt alone').toEqual(['PROMPT', 'PROMPT']);
  });
});

describe('a quit during a start', () => {
  it('goes on with the message when the first output comes after the manager has closed', async () => {
    const x = await ordered();
    await x.done();
    await x.message(MINE);
    await x.quit();
    await x.output();
    await x.result(false);
    await x.exit();
    expect(await x.next(), 'the sentence alone, no prompt').toEqual({ state: 'interrupted', got: [CONTINUE] });
  });

  it.each(['a first start', 'a message to an agent that is done', 'a pause before the quit'])('goes on after a first output and a cut result in one chunk: %s', async (how) => {
    const x = how === 'a message to an agent that is done' ? await silentMessage() : await ordered(TWO);
    if (how !== 'a message to an agent that is done') await x.spawn();
    if (how === 'a pause before the quit') await x.pause();
    await x.quit(async () => { await x.outputAndResult(false); await x.exit(); });
    expect(await x.next(), 'the turn was cut, so the agent is not done').toEqual({ state: 'interrupted', got: [CONTINUE] });
    expect([...x.runtime().procs.values()].map((proc) => proc.spec.title), 'no dependent starts on work that was not done').toEqual(['a']);
  });

  it.each([{ first: true, paused: true }, { first: true, paused: false }, { first: false, paused: true }, { first: false, paused: false }])('goes on after an output and a cut result that come apart, first start=$first, paused=$paused', async ({ first, paused }) => {
    const x = first ? await ordered() : await silentMessage();
    if (first) await x.spawn();
    if (paused) await x.pause();
    await x.quit(async () => { await x.output(); await x.result(false); await x.exit(); });
    expect(await x.next(), 'the sentence, and the prompt never again').toEqual({ state: 'interrupted', got: [CONTINUE] });
  });

  it('keeps a turn that ended well in one chunk with the first output as done', async () => {
    const x = await silentMessage();
    void x.app().shutdown();
    await flush();
    await x.outputAndResult(true);
    // The app goes before the process has exited.
    expect(await x.next(), 'nothing is left to do').toEqual({ state: 'done', got: [] });
  });

  it.each(['quit', 'crash'] as const)('gives the message of a silent process again after a %s, without the sentence', async (how) => {
    const x = await silentMessage();
    if (how === 'quit') await x.quit(x.exit);
    expect(await x.next(), 'the process may not have the message').toEqual({ state: 'interrupted', got: [how === 'quit' ? MINE : `${CRASH}\n\n${MINE}`] });
  });
});

describe('a pause during a start', () => {
  it('leaves the turn whole when the resume comes before the first output', async () => {
    const x = await ordered();
    await x.spawn();
    for (let round = 0; round < 2; round += 1) { await x.pause(); await x.resume(); }
    expect(x.proc().interruptSent, 'no interrupt is on its way').toBe(false);
    await x.output();
    await x.result(true);
    await x.exit();
    expect(x.row().state, 'the agent ends with its turn').toBe('done');
    expect(x.messages, 'the prompt alone').toHaveLength(1);
  });

  it('gives the text that came with the pause after the whole turn', async () => {
    const x = await silentMessage();
    await x.pause();
    await x.message('more');
    await x.resume();
    expect(x.proc().interruptSent, 'no interrupt is on its way').toBe(false);
    await x.output();
    expect(x.messages.slice(1), 'both texts, in order').toEqual([MINE, 'more']);
  });

  it.each(['the first output', 'the start timeout'])('interrupts the process at %s, and the resume continues the turn', async (at) => {
    const x = await silentMessage();
    await x.pause();
    await (at === 'the first output' ? x.output() : x.timeout());
    expect(x.proc().interruptSent, 'the pause reaches the turn').toBe(true);
    if (at !== 'the first output') await x.output();
    await x.result(false);
    await x.resume();
    expect(x.messages.slice(1), 'the sentence follows the message').toEqual([MINE, CONTINUE]);
  });

  it('is no crash after a crash: the message comes without the note', async () => {
    const x = await silentMessage();
    await x.pause();
    expect(await x.next(), 'the user paused the agent').toEqual({ state: 'interrupted', got: [MINE] });
  });

  it('keeps one sentence through pauses and resumes of a silent process that has it', async () => {
    const x = await ordered();
    await x.output();
    await x.pause();
    await x.result(false);
    await x.exit();
    await x.resume();
    await x.spawn();
    for (let round = 0; round < 2; round += 1) { await x.pause(); await x.resume(); }
    await x.output();
    expect(x.messages.slice(1), 'one cut turn needs one sentence').toEqual([CONTINUE]);
  });
});

describe('an interrupt that is given up and ends the turn later', () => {
  /** The pause has failed, so the agent runs, and the CLI still ends the turn. */
  async function givenUp(before: (x: Ordered) => Promise<void>): Promise<Ordered> {
    const x = await ordered();
    await x.output();
    await x.pause();
    await before(x);
    x.runtime().giveUpInterrupt(x.proc());
    await flush();
    expect(x.row().state, 'the agent goes on with its turn').toBe('running');
    return x;
  }

  it('lets the agent go on when its swarm runs', async () => {
    const x = await givenUp(async () => undefined);
    await x.resume();
    await x.result(false);
    expect(x.messages.slice(1), 'the sentence').toEqual([CONTINUE]);
    expect(x.runtime().isBusy(x.proc().spec.sessionId), 'the process has work').toBe(true);
  });

  it('gives a text that waits before the sentence', async () => {
    const x = await givenUp((y) => y.message(MINE));
    await x.resume();
    await x.result(false);
    expect(x.messages.slice(1), 'one message with both').toEqual([`${MINE}\n\n${CONTINUE}`]);
  });

  it('holds the agent while its swarm is paused', async () => {
    const x = await givenUp(async () => undefined);
    await x.result(false);
    expect(x.row(), 'the pause has the agent').toMatchObject({ state: 'interrupted', turn: 'cut' });
    expect(x.messages, 'a paused swarm gets no text').toHaveLength(1);
    await x.resume();
    expect(x.messages.slice(1), 'the resume continues the turn').toEqual([CONTINUE]);
  });

  it('gives no text when the cut turn has used up the budget of the swarm', async () => {
    const x = await givenUp(async () => undefined);
    await x.resume();
    x.runtime().finish(x.proc(), false, 5);
    await flush();
    await x.exit();
    expect(x.row().state, 'the budget ends the agent').toBe('stopped');
    expect(x.messages, 'the process gets no text').toHaveLength(1);
  });

  it('leaves an agent alone that a stop ends', async () => {
    const x = await givenUp(async () => undefined);
    await x.resume();
    void x.app().stop(x.id, { agent: 'a' }, UI);
    await flush();
    await x.result(false);
    await x.exit();
    expect(x.row().state, 'the stop holds').toBe('stopped');
    expect(x.messages, 'the process gets no text').toHaveLength(1);
  });
});

describe('a turn that ended well before the exit of the process', () => {
  it.each(['a pause', 'no pause'])('is done after a crash, with %s', async (how) => {
    const x = await ordered();
    await x.output();
    if (how === 'a pause') await x.pause();
    await x.result(true);
    expect(await x.next(), 'the agent needs no other process').toEqual({ state: 'done', got: [] });
  });

  it('is not done after a crash when a stop had come', async () => {
    const x = await ordered();
    await x.output();
    void x.app().stop(x.id, { agent: 'a' }, UI);
    await flush();
    await x.result(true);
    await x.restart();
    expect(x.row().state, 'the user had ended the agent').toBe('interrupted');
  });

  it('goes on for a text that waited when a quit comes before the exit', async () => {
    const x = await ordered();
    await x.output();
    await x.pause();
    await x.message(MINE);
    x.runtime().giveUpInterrupt(x.proc());
    await flush();
    await x.result(true);
    await x.quit(x.exit);
    expect(await x.next(), 'the text alone').toEqual({ state: 'interrupted', got: [MINE] });
  });
});

describe('a text for an agent whose turn ended well, before the exit of its process', () => {
  it('starts the agent again after a second pause and a resume', async () => {
    const x = await ordered();
    await x.output();
    await x.pause();
    await x.message(MINE);
    x.runtime().giveUpInterrupt(x.proc());
    await flush();
    await x.resume();
    await x.result(true);
    await x.pause();
    await x.resume();
    await x.exit();
    expect(x.row().state, 'the resume takes the agent along').toBe('running');
    await x.output();
    expect(x.messages.slice(1), 'the text alone').toEqual([MINE]);
  });

  it('is dropped by a stop, and the agent ends as stopped', async () => {
    const x = await ordered();
    await x.output();
    await x.pause();
    await x.result(true);
    await x.message(MINE);
    void x.app().stop(x.id, { agent: 'a' }, UI);
    await flush();
    await x.exit();
    expect(x.row(), 'the text had given the agent more work').toMatchObject({ state: 'stopped', text: null });
  });
});

describe('a turn that follows one that ended well', () => {
  it('goes on after a crash when its text was queued in the process', async () => {
    const x = await ordered();
    await x.output();
    await x.message(MINE);
    await x.result(true);
    expect(await x.next(), 'the second turn was cut').toEqual({ state: 'interrupted', got: [`${CRASH}\n\n${CONTINUE}`] });
  });

  it('goes on after a crash when its text waited for the resume', async () => {
    const x = await ordered();
    await x.output();
    await x.pause();
    await x.message(MINE);
    await x.result(true);
    await x.resume();
    expect(x.messages.slice(1), 'the text alone, since the first turn ended well').toEqual([MINE]);
    expect(await x.next(), 'the second turn was cut').toEqual({ state: 'interrupted', got: [`${CRASH}\n\n${CONTINUE}`] });
  });
});

describe('a row of an earlier build, which names no turn', () => {
  async function stored(change: { state: string; text: string | null }) {
    const x = await ordered();
    await x.output();
    const meta = x.p.meta('a');
    delete meta['turn'];
    x.p.killRows();
    x.p.db.prepare('UPDATE swarm_agents SET result_meta = ?, state = ?, resume_message = ?, interrupted_by = ? WHERE name = ?').run(JSON.stringify(meta), change.state, change.text, change.state === 'interrupted' ? 'pause' : null, 'a');
    return x;
  }

  it.each([
    { state: 'interrupted', text: null, got: CONTINUE },
    { state: 'interrupted', text: MINE, got: MINE },
    { state: 'running', text: null, got: `${CRASH}\n\n${CONTINUE}` },
    { state: 'running', text: MINE, got: `${CRASH}\n\n${MINE}` },
    { state: 'waiting', text: null, got: `${CRASH}\n\n${CONTINUE}` },
    { state: 'queued', text: null, got: CONTINUE },
    { state: 'queued', text: MINE, got: MINE },
  ])('gives a text that waits alone, and the sentence without one: $state, $text', async ({ state, text, got }) => {
    const x = await stored({ state, text });
    expect(await x.next(), 'the session never gets its prompt again').toEqual({ state: state === 'queued' ? 'queued' : 'interrupted', got: [got] });
  });

  it('adds the sentence to a text that comes after the restart', async () => {
    const x = await stored({ state: 'running', text: null });
    await x.restart();
    await x.message(MINE);
    await x.resume();
    await x.output();
    expect(x.messages.slice(1), 'the crash cut a turn').toEqual([`${CRASH}\n\n${MINE}\n\n${CONTINUE}`]);
  });
});
