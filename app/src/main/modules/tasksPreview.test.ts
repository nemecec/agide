import { expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands/CommandRegistry';
import { openStore } from '../../core/store/index';
import { createAppEventBus } from '../../core/events/index';
import { init } from './tasks';

const metadata = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock('../../core/tasks/index', async (original) => {
  const actual = await original<typeof import('../../core/tasks/index')>();
  return { ...actual,
    GitWorkingDirectoryManager: class { async findRepository() { return undefined; } },
    GhPullRequestReader: class { async read() { if (metadata.value !== undefined) return metadata.value; throw new actual.TaskStartError('gh_not_signed_in', 'Sign in required'); } },
  };
});

it('preserves the setup error code from a metadata read', async () => {
  const db = openStore(':memory:');
  const commands = new CommandRegistry();
  const handle = init({ db, commands, events: createAppEventBus(), dataDir: '/profile' } as Parameters<typeof init>[0], {
    tree: {}, sessions: { subscribe: () => () => undefined }, profile: { id: 'profile' }, permissions: {}, inbox: {}, browser: {},
    launch: { register: () => () => undefined }, agents: {},
  } as unknown as Parameters<typeof init>[1]);
  try {
    expect(await commands.invoke('task_preview', { source: 'example/project#7' }, { kind: 'ui' }), 'the renderer can offer GitHub setup').toMatchObject({ ok: false, error: { message: 'Sign in required', details: { code: 'gh_not_signed_in' } } });
  } finally { handle.dispose?.(); db.close(); }
});


it('returns the fork and base metadata used by the local preview', async () => {
  metadata.value = { number: 7, title: 'Change', url: '', state: 'OPEN', author: 'author', headRefName: 'topic', baseRefName: 'release/2', isCrossRepository: true, headRepositoryOwner: 'contributor', body: '', files: [] };
  const db = openStore(':memory:');
  const commands = new CommandRegistry();
  const handle = init({ db, commands, events: createAppEventBus(), dataDir: '/profile' } as Parameters<typeof init>[0], {
    tree: {}, sessions: { subscribe: () => () => undefined }, profile: { id: 'profile' }, permissions: {}, inbox: {}, browser: {},
    launch: { register: () => () => undefined }, agents: {},
  } as unknown as Parameters<typeof init>[1]);
  try {
    expect(await commands.invoke('task_preview', { source: 'example/project#7' }, { kind: 'ui' }), 'metadata crosses the renderer boundary').toMatchObject({ ok: true, value: { previewInput: { isCrossRepository: true, baseRefName: 'release/2' } } });
  } finally { metadata.value = undefined; handle.dispose?.(); db.close(); }
});
