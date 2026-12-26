import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { CommandRegistry } from '../commands';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { FakeSessionService } from '../session/FakeSessionService';
import { openStore } from '../store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { GitWorkingDirectoryManager } from './GitWorkingDirectoryManager';
import { TaskStartService } from './TaskStartService';
import { TaskStartStore } from './TaskStartStore';

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'task-label-'));
  const tree = new InMemoryTreeService();
  const db = openStore(':memory:');
  const inbox = new InMemoryInboxService(tree);
  onTestFinished(() => { inbox.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const commands = new CommandRegistry();
  vi.spyOn(commands, 'invoke').mockResolvedValue({ ok: true, value: { sessionId: 'started', leafId: 'leaf' } });
  const directories = new GitWorkingDirectoryManager({ baseDir: dir, appRoot: dir, env: () => ({}), knownRepositories: () => [] });
  vi.spyOn(directories, 'defaultDir').mockReturnValue(dir);
  vi.spyOn(directories, 'findRepository').mockResolvedValue({ repoPath: dir, remote: 'origin' });
  vi.spyOn(directories, 'createWorktree').mockResolvedValue({ path: dir, branch: 'task', base: 'main' });
  vi.spyOn(directories, 'readFileAtRevision').mockResolvedValue(undefined);
  const addTaskStartLabel = vi.fn();
  const store = new TaskStartStore(db);
  const service = new TaskStartService({
    tree, commands, directories, inbox, store, sessions: new FakeSessionService(),
    browser: { openTab: async () => ({ leafId: 'browser' }) },
    reader: { read: async source => ({ ...source, url: '', title: 'Sample', author: 'author', state: 'open',
      headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }) },
    labels: { addTaskStartLabel }, sourceDir: () => dir, emit: () => {},
  });
  return { service, commands, tree, store };
}

it('task start passes session cancellation on without recording a task', async () => {
  const { service, commands, store } = rig();
  vi.mocked(commands.invoke).mockResolvedValue({ ok: false, error: { code: 'failed', message: 'session was closed' } });
  const put = vi.spyOn(store, 'insert');
  await expect(service.start({ source: 'Describe the project' }, { kind: 'ui' }), 'task caller receives cancellation').rejects.toThrow('session was closed');
  expect(put, 'cancelled task has no stored record').not.toHaveBeenCalled();
});
