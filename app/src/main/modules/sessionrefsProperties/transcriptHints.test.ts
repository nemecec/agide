import { appendFileSync, linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { nodeClaudeFs } from '../../../core/claudefs';
import { EventBus } from '../../../core/events/EventBus';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import type { SessionEvent } from '../../../core/session/types';
import { key, line, moduleRig, property, random, scratch, stamp, user } from './support';

class HookSessions extends FakeSessionService {
  private readonly hooks = new EventBus<SessionEvent>();

  override subscribe(listener: (event: SessionEvent) => void) {
    const off = super.subscribe(listener);
    const offHooks = this.hooks.onAny(listener);
    return () => { off(); offHooks(); };
  }

  hook(sessionId: string, hookEvent: string, path: string) {
    this.hooks.emit({ type: 'session.hook', sessionId, hookEvent,
      payload: { session_id: sessionId, transcript_path: path } });
  }
}

async function fixture(signal: AbortSignal) {
  vi.useFakeTimers({ now: new Date(stamp), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const root = scratch();
  const rig = await moduleRig(root, signal);
  const sessions = new HookSessions();
  const handle = rig.start(sessions);
  const reported = join(root, 'projects', 'reported');
  const linkedRoot = join(root, 'alias');
  mkdirSync(reported);
  symlinkSync(root, linkedRoot);
  async function launch(id: string) {
    await sessions.create({ id, cwd: root, folderId: 'work' });
    return { file: join(reported, id + '.jsonl'), fallback: rig.file(id) };
  }
  async function poll() {
    handle.tick();
    await handle.service.idle();
  }
  const keys = (id: string) => handle.service.store.labelsOf(id).map(row => row.refKey);
  return { root, linkedRoot, sessions, launch, poll, keys, idle: handle.service.idle, stopPolling: handle.stopPolling, dispose: handle.dispose };
}

const keyLine = (n: number) => line(user(key(n)));

for (const event of ['poll', 'exit', 'quit']) {
  it('refuses hard-linked transcripts during ' + event + ' and reads an available fallback', async ({ signal }) => {
    const f = await fixture(signal);
    try {
      const { file, fallback } = await f.launch('one');
      const other = await f.launch('two');
      writeFileSync(file, keyLine(10));
      f.sessions.hook('one', 'SessionStart', file);
      writeFileSync(fallback, keyLine(20));
      linkSync(file, other.fallback);
      if (event === 'poll') await f.poll();
      if (event === 'exit') {
        await f.sessions.stop('one');
        await f.sessions.stop('two');
        await f.idle();
      }
      if (event === 'quit') await f.dispose();
      expect(f.keys('one')).toEqual([key(20)]);
      expect(f.keys('two')).toEqual([]);
    } finally { await f.dispose(); }
  });
}

property('reads the fallback after a move and retries a missing hint', async (seeds, signal) => {
  const f = await fixture(signal);
  try {
    for await (const seed of seeds) {
      const id = 's' + seed;
      const { file, fallback } = await f.launch(id);
      const n = 1 + random(seed)(300);
      writeFileSync(file, keyLine(n));
      f.sessions.hook(id, 'SessionStart', file);
      await f.poll();
      expect(f.keys(id)).toEqual([key(n)]);
      renameSync(file, fallback);
      if (seed % 3 === 1) symlinkSync(fallback, file);
      if (seed % 3 === 2) mkdirSync(file);
      if (seed % 2) f.sessions.hook(id, 'SessionEnd', file);
      appendFileSync(fallback, keyLine(n + 1));
      await f.poll();
      expect(f.keys(id)).toEqual([key(n), key(n + 1)]);
      if (seed % 3 === 0) writeFileSync(file, keyLine(n + 3));
      appendFileSync(fallback, keyLine(n + 2));
      await f.poll();
      expect(f.keys(id)).toEqual(seed % 3 === 0 ? [key(n + 3)] : [key(n), key(n + 1), key(n + 2)]);
      await f.sessions.close(id);
    }
  } finally { await f.dispose(); }
});

type Spelling = 'root link' | 'linked file' | 'other root' | 'data volume';
const spellings: Spelling[] = ['root link', 'linked file', 'other root', 'data volume'];

async function hintedFile(f: Awaited<ReturnType<typeof fixture>>, id: string, spelling: Spelling, n: number) {
  const { file, fallback } = await f.launch(id);
  writeFileSync(fallback, keyLine(n + 1));
  if (spelling === 'linked file') {
    writeFileSync(file + '.target', keyLine(n));
    symlinkSync(file + '.target', file);
  } else writeFileSync(file, keyLine(n));
  let hint = file;
  if (spelling === 'root link') hint = join(f.linkedRoot, 'projects', 'reported', id + '.jsonl');
  if (spelling === 'data volume') {
    hint = process.platform === 'darwin' ? join('/System/Volumes/Data', file)
      : join(f.linkedRoot, 'projects', 'reported', id + '.jsonl');
  }
  if (spelling === 'other root') {
    const dir = join(f.root, 'outside', 'projects', 'reported');
    mkdirSync(dir, { recursive: true });
    hint = join(dir, id + '.jsonl');
    writeFileSync(hint, keyLine(n + 2));
  }
  // On other hosts, model two resolved spellings of the same directory.
  const resolved = spelling === 'data volume' && process.platform !== 'darwin'
    ? vi.spyOn(nodeClaudeFs, 'realpath').mockReturnValueOnce(f.linkedRoot) : undefined;
  try { f.sessions.hook(id, 'SessionStart', hint); } finally { resolved?.mockRestore(); }
  return { file, fallback, accepted: spelling === 'root link' || spelling === 'data volume' };
}

property('accepts aliases of the launch root and refuses linked transcripts and unrelated roots', async (seeds, signal) => {
  const f = await fixture(signal);
  try {
    for await (const seed of seeds) {
      const id = 's' + seed;
      const spelling = spellings[seed % spellings.length]!;
      const n = 1 + random(seed)(300);
      const { accepted } = await hintedFile(f, id, spelling, n);
      await f.poll();
      expect(f.keys(id), spelling).toEqual([key(accepted ? n : n + 1)]);
      await f.sessions.close(id);
    }
  } finally { await f.dispose(); }
});

for (const spelling of spellings) {
  it('selects the transcript through ' + spelling + ' for polling and graceful quit', async ({ signal }) => {
    const f = await fixture(signal);
    try {
      const { accepted, file, fallback } = await hintedFile(f, 'one', spelling, 17);
      await f.poll();
      const first = key(accepted ? 17 : 18);
      expect(f.keys('one')).toEqual([first]);
      appendFileSync(accepted ? file : fallback, keyLine(19));
      await f.dispose();
      expect(f.keys('one')).toEqual([first, key(19)]);
    } finally { await f.dispose(); }
  });
}

it('follows a moved transcript on graceful quit before the next poll', async ({ signal }) => {
  const f = await fixture(signal);
  try {
    const { file, fallback } = await f.launch('one');
    writeFileSync(file, keyLine(33));
    f.sessions.hook('one', 'SessionStart', file);
    await f.poll();
    expect(f.keys('one')).toEqual([key(33)]);
    renameSync(file, fallback);
    f.sessions.hook('one', 'SessionEnd', file);
    appendFileSync(fallback, keyLine(34));
    await f.dispose();
    expect(f.keys('one')).toEqual([key(33), key(34)]);
  } finally { await f.dispose(); }
});

it('rechecks the pending hint captured at the end of polling before the final read', async ({ signal }) => {
  const f = await fixture(signal);
  try {
    const { file, fallback } = await f.launch('one');
    writeFileSync(fallback, keyLine(40));
    f.sessions.hook('one', 'SessionStart', file);
    await f.poll();
    expect(f.keys('one')).toEqual([key(40)]);
    await f.stopPolling();
    writeFileSync(file, keyLine(41));
    await f.dispose();
    expect(f.keys('one')).toEqual([key(41)]);
  } finally { await f.dispose(); }
});

it('drops a remembered hint when a hook finds a directory at that path', async ({ signal }) => {
  const f = await fixture(signal);
  try {
    const { file, fallback } = await f.launch('one');
    writeFileSync(file, keyLine(41));
    f.sessions.hook('one', 'SessionStart', file);
    await f.poll();
    renameSync(file, fallback);
    mkdirSync(file);
    f.sessions.hook('one', 'SessionEnd', file);
    renameSync(file, file + '.dir');
    writeFileSync(file, keyLine(42));
    await f.poll();
    expect(f.keys('one')).toEqual([key(41)]);
  } finally { await f.dispose(); }
});
