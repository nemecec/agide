import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SessionModeSource } from '../hooks/mode/SessionModeSource';
import type { AgentEnvironment } from '../isolation/types';
import { openStore } from '../store/index';
import { HOOK_FILE_SUFFIX } from './hooks';
import { FakePty, LAUNCH_STEPS, launchRig, SESSION_ID } from './launchTestKit';
import { SqliteSessionStore } from './SessionStore';
import type { SessionService } from './types';
import { LAUNCH_END_WAIT_MS } from './PtySessionService';
import { SessionError } from './types';

const terminals: FakePty[] = [];
vi.mock('node-pty', () => ({
  spawn: () => {
    const terminal = new FakePty();
    terminals.push(terminal);
    return terminal;
  },
}));
beforeEach(() => { terminals.splice(0); vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); }); });
const pause = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function send(service: SessionService, ...args: Parameters<SessionService['sendText']>) {
  const work = service.sendText(...args);
  await pause(20);
  return work;
}

const settledWithin = async (work: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([work.then(() => true), pause(ms).then(() => false)]);
const outcome = (work: Promise<unknown>): Promise<string> => work.then(() => 'started', (error: SessionError) => `${error.code}: ${error.message}`);
const CLOSED = 'launch_failed: session was closed';
const STOPPED = 'launch_failed: the session was stopped before its process started';

describe('a launch that is ended while it is prepared', () => {
  it.each(LAUNCH_STEPS)('fails at the step %s of a resume when the session is closed, waits for the cleanup, and leaves no process, grant, gate or file', async (step) => {
    const rig = launchRig(terminals);
    const held = rig.hold(step);
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const issued = rig.grants.issued;
    const closed = rig.service.close(SESSION_ID);
    expect(await settledWithin(closed, 20), 'contributors cancel immediately; provider work settles before cleanup').toBe(['mcpConfig', 'contribute', 'extraArgs'].includes(step));
    held.open();
    expect(await resumed, 'the resume').toBe(CLOSED);
    await closed;
    expect(terminals, 'no terminal was started').toEqual([]);
    expect(rig.grants.issued, 'no grant was issued after the close').toBe(issued);
    expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.grants.gates.size], 'the hook grants, the MCP grants and the gates left').toEqual([0, 0, 0]);
    expect(existsSync(join(rig.dir, 'files', SESSION_ID)), 'the session files are gone').toBe(false);
    expect(existsSync(join(rig.dir, 'events', SESSION_ID)), 'the hook directory is gone').toBe(false);
    expect(rig.service.get(SESSION_ID), 'the session is forgotten').toBeUndefined();
    expect(rig.events.at(-1), 'the close is the last event').toEqual({ type: 'session.closed', sessionId: SESSION_ID });
  });

  it.each(LAUNCH_STEPS.filter((step) => step !== 'ptyCommand'))('starts no stream-json process when the session is stopped at the step %s', async (step) => {
    const rig = launchRig(terminals, { launchPath: 'stream-json' });
    const held = rig.hold(step);
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const stopped = rig.service.stop(SESSION_ID);
    held.open();
    expect(await resumed, 'the resume').toBe(STOPPED);
    await stopped;
    expect(rig.spawned, 'the processes that were started').toEqual([]);
  });

  it('issues no grant when the session is closed before the environment is prepared', async () => {
    const rig = launchRig(terminals);
    const held = rig.hold('prepare');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const closed = rig.service.close(SESSION_ID);
    held.open();
    await Promise.all([resumed, closed]);
    expect(rig.grants.issued, 'the grants of the launch').toBe(0);
  });

  it('keeps a stopped session as exited, without a gate, and starts it at the next resume', async () => {
    const rig = launchRig(terminals);
    const held = rig.hold('ptyCommand');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const stopped = rig.service.stop(SESSION_ID);
    held.open();
    expect(await resumed, 'the resume').toBe(STOPPED);
    await stopped;
    expect([rig.service.get(SESSION_ID)?.status, terminals.length, rig.grants.gates.size], 'exited, no terminal, no gate').toEqual(['exited', 0, 0]);
    expect(await outcome(rig.service.resume(SESSION_ID)), 'the next resume').toBe('started');
    expect(terminals, 'one terminal').toHaveLength(1);
  });

  it('removes a session whose create is stopped', async () => {
    const rig = launchRig(terminals);
    const held = rig.hold('contribute');
    const created = outcome(rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir }));
    await held.reached;
    const stopped = rig.service.stop('fresh');
    held.open();
    expect(await created, 'the create').toBe(STOPPED);
    await stopped;
    expect([rig.service.get('fresh'), terminals.length, rig.grants.hooks.size, rig.grants.mcp.size], 'no session, terminal or grant').toEqual([undefined, 0, 0, 0]);
  });

  it('starts nothing at the quit of the app: the launch in preparation fails, and so does a later one', async () => {
    const rig = launchRig(terminals);
    const held = rig.hold('ptyCommand');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const quit = rig.service.shutdown();
    held.open();
    expect(await resumed, 'the launch in preparation').toBe(CLOSED);
    await quit;
    expect(await outcome(rig.service.resume(SESSION_ID)), 'a launch after the quit').toBe(CLOSED);
    expect(terminals, 'no terminal was started').toEqual([]);
  });

  it('ends a process whose start had begun when the session was closed', async () => {
    const rig = launchRig(terminals, { launchPath: 'stream-json' });
    const held = rig.hold('spawn');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const closed = rig.service.close(SESSION_ID);
    held.open();
    expect(await resumed, 'the spawn went ahead and was ended').toBe(CLOSED);
    await closed;
    expect(rig.terminated, 'the process was ended').toEqual([SESSION_ID]);
    expect(rig.events.at(-1)?.type, 'close is the last event').toBe('session.closed');
    expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.service.get(SESSION_ID)], 'no grant and no session left').toEqual([0, 0, undefined]);
  });

  it('refuses a resume while the session is closed', async () => {
    const rig = launchRig(terminals);
    const closed = rig.service.close(SESSION_ID);
    expect(await outcome(rig.service.resume(SESSION_ID)), 'the resume').toBe(CLOSED);
    await closed;
    expect(terminals, 'no terminal was started').toEqual([]);
  });

  it('takes a second close, and a resume, after a close that failed', async () => {
    const rig = launchRig(terminals);
    await rig.service.resume(SESSION_ID);
    const environment = [...(rig.service as unknown as { environments: Set<{ terminate: () => Promise<void> }> }).environments][0]!;
    const terminate = environment.terminate;
    environment.terminate = () => Promise.reject(new Error('the process does not end'));
    await expect(rig.service.close(SESSION_ID), 'the close that fails').rejects.toThrow('the process does not end');
    environment.terminate = terminate;
    await rig.service.close(SESSION_ID);
    expect(rig.service.get(SESSION_ID), 'the session is forgotten').toBeUndefined();
  });
});

describe('the mode of a launch', () => {
  const checkMode = (mode: string, capabilities: { filesystem: string }): void => {
    if (mode === 'bypassPermissions' && capabilities.filesystem !== 'enforced') throw new SessionError('launch_failed', 'the mode is refused here');
  };

  it('is checked with the capabilities of the provider that the launch uses, before anything is prepared', async () => {
    const rig = launchRig(terminals, { permissionMode: 'bypassPermissions', service: { checkMode } });
    expect(await outcome(rig.service.resume(SESSION_ID)), 'a resume under a provider without limits').toBe('launch_failed: the mode is refused here');
    expect(await outcome(rig.service.create({ folderId: 'f', cwd: rig.dir, permissionMode: 'bypassPermissions' })), 'a create under it').toBe('launch_failed: the mode is refused here');
    expect([terminals.length, rig.grants.issued, rig.provider.calls.length], 'no terminal, grant or step of the provider').toEqual([0, 0, 0]);
    expect(rig.service.get(SESSION_ID)?.status, 'the session stays').toBe('exited');
    rig.service.setPermissionMode(SESSION_ID, 'plan');
    expect(await outcome(rig.service.resume(SESSION_ID)), 'a resume in another mode').toBe('started');
  });

  it('starts bypass under a provider that qualifies', async () => {
    const rig = launchRig(terminals, { permissionMode: 'bypassPermissions', capabilities: { filesystem: 'enforced', network: 'allowlist' }, service: { checkMode } });
    expect(await outcome(rig.service.resume(SESSION_ID)), 'the resume').toBe('started');
  });

  it('is the mode that the last process reported, also after the app starts again, and never a looser one', async () => {
    const db = openStore(':memory:');
    onTestFinished(() => db.close());
    const store = new SqliteSessionStore(db);
    const rig = launchRig(terminals, { service: { store } });
    const session = await rig.service.create({ folderId: 'f', cwd: rig.dir, permissionMode: 'acceptEdits' });
    const source = new SessionModeSource({ endpoint: { subscribe: rig.onHook }, sessions: rig.service, emit: () => undefined });
    const afterRestart = () => launchRig(terminals, { service: { store } }).service.get(session.id)?.permissionMode;
    rig.hook('PreToolUse', { permission_mode: 'plan' }, session.id);
    expect(afterRestart(), 'the stricter mode').toBe('plan');
    rig.hook('PreToolUse', { permission_mode: 'bypassPermissions' }, session.id);
    expect(source.reported(session.id)?.mode, 'the looser mode is reported').toBe('bypassPermissions');
    expect(afterRestart(), 'the looser mode is not stored').toBe('plan');
  });
});

describe('the first prompt', () => {
  const rejections: unknown[] = [];
  const onRejection = (error: unknown): void => void rejections.push(error);

  it('is typed into the process of its create', async () => {
    const rig = launchRig(terminals);
    await rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir, prompt: 'do it' });
    rig.hook('Stop', {}, 'fresh');
    await pause(120);
    expect(terminals[0]?.writes, 'the prompt and its Enter').toEqual(['do it', '\r']);
  });

  it.each(['before the session is idle', 'between the first idle and the typing'])('goes with its process when that ends %s', async (when) => {
    const rig = launchRig(terminals);
    await rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir, prompt: 'do it' });
    if (when.startsWith('between')) rig.hook('Stop', {}, 'fresh');
    terminals[0]!.exit();
    await rig.service.resume('fresh');
    rig.hook('Stop', {}, 'fresh');
    await pause(120);
    expect(terminals.map((terminal) => terminal.writes), 'neither process got the prompt').toEqual([[], []]);
  });

  it('is logged when the process takes no input, and nothing is thrown', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.on('unhandledRejection', onRejection);
    onTestFinished(() => {
      logged.mockRestore();
      process.off('unhandledRejection', onRejection);
    });
    const rig = launchRig(terminals);
    await rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir, prompt: 'do it', launchPath: 'stream-json' });
    rig.streams[0]!.failWith = new Error('EPIPE');
    rig.hook('Stop', {}, 'fresh');
    await pause(120);
    expect(logged.mock.calls.map((call) => call[0]), 'the log names the session and the reason').toEqual(['the first prompt of session fresh was not sent: EPIPE']);
    expect(rejections, 'no rejection without a handler').toEqual([]);
    expect(rig.events).toContainEqual({ type: 'session.text_failed', sessionId: 'fresh', text: 'do it', reason: 'The first prompt was not sent: EPIPE' });
  });

  it('counts as sent when the user submits it before the Enter of the app', async () => {
    const rig = launchRig(terminals);
    await rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir, prompt: 'do it' });
    rig.hook('Stop', {}, 'fresh');
    await pause(40);
    rig.service.write('fresh', '\r');
    rig.hook('UserPromptSubmit', { prompt: 'do it' }, 'fresh');
    await pause(80);
    expect(terminals[0]?.writes, 'one Enter, of the user').toEqual(['do it', '\r']);
    expect(rig.events.filter((event) => event.type === 'session.text_failed'), 'no failure').toEqual([]);
  });

  it('is reported with its text when the user typed before the Enter, and again when the user submitted it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => logged.mockRestore());
    const rig = launchRig(terminals);
    await rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir, prompt: 'do it' });
    rig.hook('Stop', {}, 'fresh');
    await pause(40);
    rig.service.write('fresh', ' now');
    await pause(80);
    expect(rig.events, 'the reason names the prompt itself').toContainEqual({ type: 'session.text_failed', sessionId: 'fresh', text: 'do it', reason: expect.stringMatching(/^The first prompt was not sent: the terminal got other input before the Enter/) });
    rig.service.write('fresh', '\r');
    rig.hook('UserPromptSubmit', { prompt: 'do it now' }, 'fresh');
    expect(rig.events, 'the prompt went in').toContainEqual({ type: 'session.text_submitted', sessionId: 'fresh', text: 'do it' });
  });
});

describe('a text that was typed and not submitted', () => {
  const allow = (): undefined => undefined;
  const refuseEnter = () => {
    let checks = 0;
    return (): string | undefined => ((checks += 1) === 2 ? 'a dialog opened' : undefined);
  };

  async function idleRig() {
    const rig = launchRig(terminals);
    await rig.service.resume(SESSION_ID);
    rig.hook('Stop');
    const terminal = terminals[0]!;
    expect(await send(rig.service, SESSION_ID, 'first line', refuseEnter()), 'the line stopped before its Enter').toEqual({ sent: false, typed: true, reason: 'a dialog opened' });
    return { ...rig, terminal };
  }

  it('is submitted alone by the same text when that comes again', async () => {
    const { service, terminal } = await idleRig();
    expect(await send(service, SESSION_ID, 'first line', allow), 'the same text').toEqual({ sent: true });
    expect(terminal.writes, 'the text once, then its Enter').toEqual(['first line', '\r']);
  });

  it('is submitted alone before another text, which waits for the next turn', async () => {
    const { service, terminal, hook } = await idleRig();
    expect(await send(service, SESSION_ID, 'second line', allow), 'the other text').toMatchObject({ sent: false, typed: false, reason: expect.stringContaining('was submitted first; send this text again') });
    expect(terminal.writes, 'the Enter of the first line only').toEqual(['first line', '\r']);
    expect(await send(service, SESSION_ID, 'second line', allow), 'before the CLI took the first line').toMatchObject({ sent: false, typed: false, reason: expect.stringContaining('still on its way') });
    hook('UserPromptSubmit', { prompt: 'first line' });
    hook('Stop');
    await pause();
    expect(await send(service, SESSION_ID, 'second line', allow), 'after the turn').toEqual({ sent: true });
    expect(terminal.writes, 'each line with its own Enter').toEqual(['first line', '\r', 'second line', '\r']);
  });

  it('gets no Enter while the guard refuses', async () => {
    const { service, terminal } = await idleRig();
    expect(await send(service, SESSION_ID, 'first line', () => 'a dialog is open'), 'the same text while a dialog shows').toEqual({ sent: false, typed: false, reason: 'a dialog is open' });
    expect(terminal.writes, 'no key was pressed').toEqual(['first line']);
  });

  it('takes no text and no Enter of the app after raw terminal input, until a prompt was submitted', async () => {
    const { service, terminal, hook } = await idleRig();
    service.write(SESSION_ID, 'x');
    for (const text of ['first line', 'second line']) expect(await send(service, SESSION_ID, text, allow), text).toMatchObject({ sent: false, typed: false });
    hook('UserPromptSubmit', { prompt: '<task-notification><status>completed</status></task-notification>' });
    hook('Stop');
    expect(await send(service, SESSION_ID, 'second line', allow), 'after the turn of a background task').toMatchObject({ sent: false, typed: false });
    hook('UserPromptSubmit', { prompt: 'a prompt from before the line' });
    hook('Stop');
    expect(await send(service, SESSION_ID, 'second line', allow), 'after a prompt that no Enter since the line submitted').toMatchObject({ sent: false, typed: false });
    expect(terminal.writes, 'nothing of the app after the input').toEqual(['first line', 'x']);
    hook('UserPromptSubmit', { prompt: 'first linex' });
    hook('Stop');
    expect(await send(service, SESSION_ID, 'second line', allow), 'after the prompt was submitted').toEqual({ sent: true });
  });

  it.each([
    ['cleared the line and submitted another prompt', '\x15my own prompt\r', 'my own prompt'],
    ['corrected the line and submitted it', '\x7fE\r', 'first linE'],
  ])('leaves the prompt free after the user %s', async (_what, keys, prompt) => {
    const { service, hook, events } = await idleRig();
    service.write(SESSION_ID, keys);
    hook('UserPromptSubmit', { prompt: '<task-notification><status>completed</status></task-notification>' });
    hook('Stop');
    expect(await send(service, SESSION_ID, 'second line', allow), 'after the turn of a background task').toMatchObject({ sent: false, typed: false });
    hook('UserPromptSubmit', { prompt });
    hook('Stop');
    expect(await send(service, SESSION_ID, 'second line', allow), 'after the prompt of the user').toEqual({ sent: true });
    expect(events.filter((event) => event.type === 'session.text_submitted'), 'the line itself was not submitted').toEqual([]);
  });

  it('is gone from the prompt after a /clear', async () => {
    const { service, terminal, dir } = await idleRig();
    service.write(SESSION_ID, '\x15/clear\r');
    writeFileSync(join(dir, 'events', SESSION_ID, `clear${HOOK_FILE_SUFFIX}`), JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear' }));
    await pause(50);
    expect(await send(service, SESSION_ID, 'second line', allow), 'the next text').toEqual({ sent: true });
    expect(terminal.writes.slice(-2), 'the text and its Enter').toEqual(['second line', '\r']);
  });

  it('refuses a text without a guard, which could not wait for a dialog, and says why', async () => {
    const { service, terminal } = await idleRig();
    expect(() => service.sendText(SESSION_ID, 'text of the user'), 'the text of the user').toThrow(expect.objectContaining({ code: 'prompt_taken' }));
    expect(terminal.writes, 'nothing more was typed').toEqual(['first line']);
  });

  it('is gone with its process', async () => {
    const { service, terminal, hook } = await idleRig();
    terminal.exit();
    await service.resume(SESSION_ID);
    hook('Stop');
    expect(await send(service, SESSION_ID, 'second line', allow), 'the text of the next process').toEqual({ sent: true });
    expect(terminals[1]!.writes, 'the next terminal').toEqual(['second line', '\r']);
  });
});


describe('launch ownership and bounded waits', () => {
  it('refuses a reentrant resume until the failed launch settles', async () => {
    const rig = launchRig(terminals, { service: { checkMode: () => { throw new Error('refused'); } } });
    let nested: Promise<string> | undefined;
    let attempted = false;
    rig.service.subscribe((event) => {
      if (!attempted && event.type === 'session.status_changed' && event.session.status === 'exited') {
        attempted = true;
        nested = outcome(rig.service.resume(SESSION_ID));
      }
    });
    await outcome(rig.service.resume(SESSION_ID));
    expect(await nested).toBe(`already_running: session ${SESSION_ID} runs`);
  });

  it.each(['close', 'stop', 'shutdown'] as const)('bounds %s while preparation is held and cleans up when it returns', async (action) => {
    const rig = launchRig(terminals);
    const held = rig.hold('prepare');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const ended = action === 'shutdown' ? rig.service.shutdown() : rig.service[action](SESSION_ID);
    await pause(LAUNCH_END_WAIT_MS);
    await ended;
    held.open();
    expect(await resumed).toBe(action === 'stop' ? STOPPED : CLOSED);
    expect(terminals).toEqual([]);
    expect(rig.grants.gates.size).toBe(0);
  });

  it('ends a stream that arrives after the stop wait expires and forgets its gate', async () => {
    const rig = launchRig(terminals, { launchPath: 'stream-json' });
    const held = rig.hold('spawn');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const stopped = rig.service.stop(SESSION_ID);
    await pause(LAUNCH_END_WAIT_MS);
    await stopped;
    held.open();
    expect(await resumed).toBe(STOPPED);
    expect(rig.terminated).toEqual([SESSION_ID]);
    expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.grants.gates.size], 'late stop revokes all grants').toEqual([0, 0, 0]);
  });

  it('ends a stream that arrives after the wait of a close expires', async () => {
    const rig = launchRig(terminals, { launchPath: 'stream-json' });
    const held = rig.hold('spawn');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const closed = rig.service.close(SESSION_ID);
    await pause(LAUNCH_END_WAIT_MS);
    await closed;
    held.open();
    expect(await resumed, 'the caller of the launch hears of the close').toBe(CLOSED);
    expect(rig.terminated, 'the late process is ended').toEqual([SESSION_ID]);
    expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.grants.gates.size], 'no grant is left').toEqual([0, 0, 0]);
  });

  it('announces no exit of a stream that could not be ended after the wait of a close expired', async () => {
    const rig = launchRig(terminals, { launchPath: 'stream-json' });
    const held = rig.hold('spawn');
    const resumed = outcome(rig.service.resume(SESSION_ID));
    await held.reached;
    const [environment] = (rig.service as unknown as { environments: Set<AgentEnvironment> }).environments;
    environment!.terminate = async () => { throw new Error('cannot terminate'); };
    const closed = rig.service.close(SESSION_ID);
    await pause(LAUNCH_END_WAIT_MS);
    await closed;
    held.open();
    await resumed;
    rig.streams[0]!.exit();
    expect(rig.events.map((event) => event.type).slice(-1), 'the close is the last event of the session').toEqual(['session.closed']);
  });

  it.each(['prepare', 'extraArgs', 'ptyCommand'] as const)('uses the mode set during %s', async (step) => {
    const rig = launchRig(terminals);
    const held = rig.hold(step);
    const resumed = rig.service.resume(SESSION_ID);
    await held.reached;
    rig.service.setPermissionMode(SESSION_ID, 'plan');
    held.open();
    await resumed;
    const launch = rig.provider.calls.filter((call) => call.step === 'ptyCommand').at(-1)?.detail as { args: string[] };
    expect(launch.args).toContain('plan');
  });
});

it('refuses Enter after a user edit during the submit delay', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  rig.hook('Stop');
  const sent = rig.service.sendText(SESSION_ID, 'notice', () => undefined);
  await pause();
  rig.service.write(SESSION_ID, 'half a prompt');
  await pause(20);
  expect(await sent).toMatchObject({ sent: false, typed: true });
  expect(terminals[0]?.writes).toEqual(['notice', 'half a prompt']);
});

it('keeps the typed mark when an earlier prompt hook arrives', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  rig.hook('Stop');
  rig.service.write(SESSION_ID, 'earlier prompt\r');
  const sent = rig.service.sendText(SESSION_ID, 'notice', () => rig.service.get(SESSION_ID)?.status === 'idle' ? undefined : 'busy');
  await pause();
  rig.hook('UserPromptSubmit', { prompt: 'earlier prompt' });
  await pause(20);
  expect(await sent).toMatchObject({ sent: false });
  rig.hook('Stop');
  await send(rig.service, SESSION_ID, 'other', () => undefined);
  expect(terminals[0]?.writes).toEqual(['earlier prompt\r', 'notice', '\r']);
});

it('ignores focus reports and the usage pause Esc after a typed line', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  rig.hook('Stop');
  const sent = rig.service.sendText(SESSION_ID, 'notice', () => undefined);
  await pause();
  rig.service.write(SESSION_ID, '\x1b[O');
  rig.service.write(SESSION_ID, '\x1b', 'app');
  await pause(20);
  expect(await sent).toEqual({ sent: true });
});

it('publishes the updated subagent state to hook subscribers', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  rig.hook('Stop');
  rig.hook('SubagentStart', { agent_id: 'a' });
  let running: boolean | undefined;
  rig.service.subscribe((event) => {
    if (event.type === 'session.hook' && event.hookEvent === 'SubagentStop') running = rig.service.subagentRunning(SESSION_ID);
  });
  rig.hook('SubagentStop', { agent_id: 'a' });
  expect(running).toBe(false);
});

it('revokes the hook grant when the process exits', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  expect(rig.grants.hooks.has(SESSION_ID)).toBe(true);
  terminals[0]!.exit();
  expect(rig.grants.hooks.has(SESSION_ID)).toBe(false);
});

it.each(['prepare', 'spawn'] as const)('keeps a closing launch id reserved and publishes no events after close during %s', async (step) => {
  const rig = launchRig(terminals, { launchPath: 'stream-json' });
  const held = rig.hold(step);
  const resumed = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  const closed = rig.service.close(SESSION_ID);
  await pause(LAUNCH_END_WAIT_MS);
  await closed;
  await expect(rig.service.create({ id: SESSION_ID, folderId: 'f', cwd: rig.dir })).rejects.toThrow('is in use');
  const events = rig.events.length;
  held.open();
  expect(await resumed).toBe(CLOSED);
  expect(rig.events).toHaveLength(events);
});

it.each(['prepare', 'settings.json', 'ptyCommand'] as const)('refuses a mode changed to bypass during %s', async (step) => {
  const rig = launchRig(terminals, { service: { checkMode: (mode) => {
    if (mode === 'bypassPermissions') throw new SessionError('launch_failed', 'mode refused');
  } } });
  const held = rig.hold(step);
  const resumed = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  rig.service.setPermissionMode(SESSION_ID, 'bypassPermissions');
  held.open();
  expect(await resumed).toBe('launch_failed: mode refused');
  if (step === 'prepare') expect(rig.grants.issued).toBe(0);
  if (step === 'settings.json') expect(rig.provider.calls.filter((call) => call.step === 'ptyCommand')).toEqual([]);
  expect(terminals).toEqual([]);
});

it.each(['create', 'adopt'] as const)('reserves case aliases during a closed launch for %s', async (action) => {
  const rig = launchRig(terminals);
  const held = rig.hold('prepare');
  const created = outcome(rig.service.create({ id: 'Alpha', folderId: 'f', cwd: rig.dir }));
  await held.reached;
  const closed = rig.service.close('Alpha');
  await pause(LAUNCH_END_WAIT_MS);
  await closed;
  const input = { id: 'alpha', folderId: 'f', cwd: rig.dir, title: 'Alias' };
  if (action === 'create') await expect(rig.service.create(input)).rejects.toThrow('is in use');
  else expect(() => rig.service.adopt(input)).toThrow('is in use');
  held.open();
  expect(await created).toBe(CLOSED);
  expect(rig.service.adopt(input).id).toBe('alpha');
});

it('refuses a case alias of an adopted session in memory', () => {
  const rig = launchRig(terminals);
  rig.service.adopt({ id: 'Alpha', folderId: 'f', cwd: rig.dir, title: 'First' });
  expect(() => rig.service.adopt({ id: 'alpha', folderId: 'f', cwd: rig.dir, title: 'Alias' })).toThrow('is in use');
});

it.each(['close', 'shutdown'] as const)('gives %s precedence over a stop during the same launch', async (action) => {
  const rig = launchRig(terminals);
  const held = rig.hold('prepare');
  const launched = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  const stopped = rig.service.stop(SESSION_ID);
  const closed = action === 'close' ? rig.service.close(SESSION_ID) : rig.service.shutdown();
  held.open();
  await Promise.all([stopped, closed]);
  expect(await launched, 'close or quit owns the cancellation').toBe(CLOSED);
  expect(terminals, 'no process starts').toEqual([]);
  expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.grants.gates.size], 'no grant survives').toEqual([0, 0, 0]);
});

it('refuses a changed mode while a contributor never answers', async () => {
  const rig = launchRig(terminals, { service: { checkMode: (mode) => {
    if (mode === 'bypassPermissions') throw new SessionError('launch_failed', 'mode refused');
  } } });
  const held = rig.hold('contribute');
  const launched = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  rig.service.setPermissionMode(SESSION_ID, 'bypassPermissions');
  expect(await launched, 'the contributor cannot hold a refused launch open').toBe('launch_failed: mode refused');
  expect(terminals, 'no process starts').toEqual([]);
  expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.grants.gates.size], 'no grant survives').toEqual([0, 0, 0]);
  held.open();
});

it('clears the typing delay when its process stops', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  rig.hook('Stop');
  const sent = rig.service.sendText(SESSION_ID, 'unfinished', () => undefined);
  await pause();
  await rig.service.stop(SESSION_ID);
  expect(await sent, 'the stopped process settles its typing without waiting for Enter').toMatchObject({ sent: false, typed: true });
  expect(vi.getTimerCount(), 'no typing or status timer survives stop').toBe(0);
});
