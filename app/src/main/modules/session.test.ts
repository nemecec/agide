import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Caller } from '../../core/commands/index';
import { writeFakeSrt } from '../../core/isolation/fakeSrt';
import { FileProfileStore } from '../../core/profile/index';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

/** What the session module adds to each launch for agent coordination: the CLI's channel between sessions and the denied read of the lock directory. */

const FAKE_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'session', 'fixtures', 'fake-claude.mjs');
const ui: Caller = { kind: 'ui' };

let dir: string;
let work: string;
let app: AppModules | undefined;
const saved = { ...process.env };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'session-module-')));
  work = realpathSync(mkdtempSync(join(tmpdir(), 'session-module-work-')));
  process.env['AGIDE_CLAUDE_BIN'] = FAKE_CLAUDE;
  process.env['AGIDE_SESSION_CWD'] = work;
  process.env['AGIDE_TASK_BASE'] = join(dir, 'tasks');
  process.env['FAKE_CLAUDE_RECORD'] = join(dir, 'launches.jsonl');
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir, work);
  }
});

type LaunchSettings = { crossSessionInbound?: string; permissions?: { deny?: string[] } };

/** The `--settings` of every recorded launch, in launch order. Under `inbox-dir` they are inline JSON. */
function launchedSettings(): LaunchSettings[] {
  const file = join(dir, 'launches.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const { args } = JSON.parse(line) as { args: string[] };
      return JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') as LaunchSettings;
    });
}

async function launched(count: number): Promise<LaunchSettings[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = launchedSettings();
    if (found.length >= count) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for launch ${count}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createSession(running: AppModules): Promise<string> {
  const folder = await running.commands.invoke('ui_create_folder', { title: 'A' }, ui);
  if (!folder.ok) throw new Error(folder.error.message);
  const created = await running.commands.invoke('session_create', { folderId: (folder.value as { id: string }).id, cwd: work }, ui);
  if (!created.ok) throw new Error(created.error.message);
  return (created.value as { sessionId: string }).sessionId;
}

describe('the session module and the CLI\'s channel between sessions', () => {
  it('closes the channel at each launch while the profile setting is off, and leaves it open for sessions started after the user turns it on', async () => {
    app = await startAppModules({ dataDir: dir });
    const { profile } = app.services;
    profile.store.updateSettings(profile.id, { hooks: { transport: 'inbox-dir' } } as never);
    await createSession(app);
    const [closed] = await launched(1);
    expect([closed?.crossSessionInbound, closed?.permissions?.deny?.includes('ListAgents')], 'a session of a profile with the default setting').toEqual(['refuse', true]);

    profile.store.updateSettings(profile.id, { hooks: { transport: 'inbox-dir' }, coord: { cliCrossSession: true } } as never);
    await createSession(app);
    const open = (await launched(2))[1];
    expect([open?.crossSessionInbound, open?.permissions?.deny?.includes('ListAgents') ?? false], 'a session started after the setting was turned on').toEqual([undefined, false]);
  });

  it('denies an srt session of the profile process the read of the lock directory of the machine below the app root', async () => {
    const profile = { root: join(dir, 'root'), id: 'default' };
    const store = new FileProfileStore({ root: profile.root, ownerId: profile.id });
    store.create({ id: profile.id, name: 'Default', colour: '#5b7fa6' });
    store.updateSettings(profile.id, { isolation: { provider: 'srt', options: {} } });
    mkdirSync(join(dir, 'bin'));
    process.env['AGIDE_SRT_BIN'] = writeFakeSrt(join(dir, 'bin'));
    app = await startAppModules({ dataDir: dir, dbPath: join(dir, 'app.db'), profile });
    const sessionId = await createSession(app);
    const settings = join(dir, 'isolation', 'srt', sessionId, 'srt.json');
    const deadline = Date.now() + 8000;
    while (!existsSync(settings) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const { denyRead } = (JSON.parse(readFileSync(settings, 'utf8')) as { filesystem: { denyRead: string[] } }).filesystem;
    expect(denyRead, 'the lock directory beside the profiles of the app root').toContain(join(profile.root, 'coord'));
  });
});
