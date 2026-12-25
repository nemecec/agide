import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { NoticeDeliveryKind } from '../../core/inbox/index';
import { PtySessionService } from '../../core/session/PtySessionService';
import { StreamSpawners, type StreamSpawnRequest } from '../../core/session/streamSpawner';
import type { SessionEvent } from '../../core/session/types';
import { spawnStandIn } from '../../core/swarm/fixtures/standIn.mjs';
import { createNoticeDelivery } from './ask';
import { removeTrees } from '../../core/fixtures/tempTrees';

vi.setConfig({ testTimeout: 20_000 });

const FAKE_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'session', 'fixtures', 'fake-claude.mjs');
let dir: string;
let workdir: string;
let service: PtySessionService;
const events: SessionEvent[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ask-delivery-'));
  workdir = realpathSync(mkdtempSync(join(tmpdir(), 'ask-delivery-cwd-')));
  mkdirSync(join(dir, 'events'));
  events.length = 0;
});
afterEach(async () => {
  try {
    await service?.shutdown();
  } finally {
    removeTrees(dir, workdir);
  }
});

const output = (id: string): string => events.flatMap((event) => (event.type === 'session.output' && event.sessionId === id ? [event.data] : [])).join('');

async function until(what: string, probe: () => boolean): Promise<void> {
  const end = Date.now() + 8000;
  while (!probe()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Runs the `SessionStart` hook commands of the launch settings, as the CLI does when it is ready. */
function sessionStarted(request: StreamSpawnRequest): void {
  const settings = JSON.parse(request.args[request.args.indexOf('--settings') + 1] ?? '{}') as { hooks?: { SessionStart?: { hooks: { command: string }[] }[] } };
  const payload = JSON.stringify({ session_id: request.session.id, hook_event_name: 'SessionStart' });
  for (const group of settings.hooks?.SessionStart ?? []) for (const hook of group.hooks) spawnSync('/bin/sh', ['-c', hook.command], { input: payload });
}

const notice = (sessionId: string, onDelivered: (how: NoticeDeliveryKind) => void) => ({
  recordId: 'r1',
  sessionId,
  noticeLine: 'Inbox answer ready for question r1. Read it with inbox_ask_result.',
  contextLine: 'c',
  onDelivered,
});

/** No permission dialog can show. */
const noDialog = (): undefined => undefined;
const noAssistant = { isAssistantSession: (): boolean => false };

describe('the notice delivery of the ask module over the session service', () => {
  it('types the line into an idle PTY session and submits it', async () => {
    service = new PtySessionService({ eventsDir: join(dir, 'events'), claudeBinary: FAKE_CLAUDE, baseEnv: { PATH: process.env['PATH'], FAKE_CLAUDE_RECORD: join(dir, 'launches.jsonl') }, submitDelayMs: 20, firstPromptDelayMs: 20, killTimeoutMs: 300 });
    service.subscribe((event) => events.push(event));
    const session = await service.create({ folderId: 'f1', cwd: workdir });
    await until('idle status', () => service.get(session.id)?.status === 'idle');
    const delivered: NoticeDeliveryKind[] = [];
    createNoticeDelivery(service, noAssistant, noDialog).enqueue(notice(session.id, (how) => delivered.push(how)));
    await until('the echo of the submitted line', () => output(session.id).includes('echo: Inbox answer ready for question r1. Read it with inbox_ask_result.'));
    expect(delivered, 'a PTY session is told through the typed notice').toEqual(['notice']);
  });

  it('writes the line as a user message to an idle stream-json session', async () => {
    const texts: string[] = [];
    const children: ChildProcess[] = [];
    onTestFinished(() => void children.forEach((child) => child.kill('SIGKILL')));
    const slot = new StreamSpawners();
    slot.set({
      spawn: async (request: StreamSpawnRequest) => {
        const child = spawnStandIn();
        children.push(child);
        await new Promise((resolve) => child.once('spawn', resolve));
        sessionStarted(request);
        return { pid: child.pid!, sendText: (text: string) => texts.push(text), onExit: (listener) => void child.once('exit', listener) };
      },
    });
    service = new PtySessionService({ eventsDir: join(dir, 'events'), claudeBinary: FAKE_CLAUDE, streamSpawner: slot, killTimeoutMs: 300 });
    const session = await service.create({ id: 'agent-1', folderId: 'f1', cwd: workdir, launchPath: 'stream-json', permissionMode: 'default' });
    const delivery = createNoticeDelivery(service, noAssistant, noDialog);
    const delivered: NoticeDeliveryKind[] = [];
    await until('the stream session to be idle', () => service.get(session.id)?.status === 'idle');
    delivery.enqueue(notice(session.id, (how) => delivered.push(how)));
    expect(texts, 'the stream process gets the line as its user message').toEqual(['Inbox answer ready for question r1. Read it with inbox_ask_result.']);
    expect(delivered, 'a stream-json session is told through stdin').toEqual(['stdin']);
  });

  it('marks the notice failed when the write to the stream-json process throws, and holds the session for no line', async () => {
    const texts: string[] = [];
    const children: ChildProcess[] = [];
    onTestFinished(() => void children.forEach((child) => child.kill('SIGKILL')));
    const slot = new StreamSpawners();
    slot.set({
      spawn: async (request: StreamSpawnRequest) => {
        const child = spawnStandIn();
        children.push(child);
        await new Promise((resolve) => child.once('spawn', resolve));
        sessionStarted(request);
        const sendText = (text: string): void => {
          if (text.includes('question r1.')) throw new Error('the process takes no more input');
          texts.push(text);
        };
        return { pid: child.pid!, sendText, onExit: (listener) => void child.once('exit', listener) };
      },
    });
    service = new PtySessionService({ eventsDir: join(dir, 'events'), claudeBinary: FAKE_CLAUDE, streamSpawner: slot, killTimeoutMs: 300 });
    const session = await service.create({ id: 'agent-1', folderId: 'f1', cwd: workdir, launchPath: 'stream-json', permissionMode: 'default' });
    const delivery = createNoticeDelivery(service, noAssistant, noDialog);
    await until('the stream session to be idle', () => service.get(session.id)?.status === 'idle');
    const first: NoticeDeliveryKind[] = [];
    delivery.enqueue(notice(session.id, (how) => first.push(how)));
    expect(first, 'the notice whose write threw').toEqual(['failed']);
    const second: NoticeDeliveryKind[] = [];
    delivery.enqueue({ ...notice(session.id, (how) => second.push(how)), recordId: 'r2', noticeLine: 'Inbox answer ready for question r2. Read it with inbox_ask_result.' });
    expect(second, 'the next notice goes at once: the failed line started no wait for a turn').toEqual(['stdin']);
    expect(texts, 'only the next line reached the process').toEqual(['Inbox answer ready for question r2. Read it with inbox_ask_result.']);
  });
});
