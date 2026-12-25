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
import { DEFAULT_INSTRUCTION } from './promptComposer';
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
  vi.spyOn(directories, 'removeWorktree').mockResolvedValue(undefined);
  const addTaskStartLabel = vi.fn();
  const sessions = new FakeSessionService();
  const service = new TaskStartService({
    tree, commands, directories, inbox, store: new TaskStartStore(db), sessions,
    browser: { openTab: async () => ({ leafId: 'browser' }) },
    reader: { read: async source => ({ ...source, url: '', title: 'Sample', author: 'author', state: 'open',
      headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }) },
    labels: { addTaskStartLabel }, sourceDir: () => dir, emit: () => {},
  });
  return { service, addTaskStartLabel, tree, commands, sessions };
}

it.each([
  ['sample/repo#2', undefined, 'review'],
  ['sample/repo#2', '', 'review'],
  ['sample/repo#2', ' \t ', 'review'],
  ['sample/repo#2', DEFAULT_INSTRUCTION['pull-request'], 'review'],
  ['sample/repo#2', 'Update the tests', 'mentioned'],
  ['DEMO-2', undefined, 'mentioned'],
  ['Describe the project', undefined, undefined],
] as const)('labels a task from %s with instruction %j', async (source, instruction, relation) => {
  const { service, addTaskStartLabel } = rig();
  const result = await service.start({ source, instruction }, { kind: 'ui' });
  if (relation) expect(addTaskStartLabel).toHaveBeenCalledExactlyOnceWith(result.sessionId, source, relation);
  else expect(addTaskStartLabel).not.toHaveBeenCalled();
});

it('keeps the task session when its label cannot be written', async () => {
  const { service, addTaskStartLabel } = rig();
  addTaskStartLabel.mockRejectedValue(new Error('store unavailable'));
  await expect(service.start({ source: 'DEMO-2' }, { kind: 'ui' })).resolves.toMatchObject({ sessionId: 'started' });
  expect(addTaskStartLabel).toHaveBeenCalledOnce();
});

it.each(['ui', 'agent', 'assistant'] as const)('records each task title source for %s', async kind => {
  for (const source of ['sample/repo#2', 'DEMO-2', 'Describe the project']) {
    const { service, tree, commands, sessions } = rig();
    const folderId = tree.createFolder({ title: 'Scope', titleSource: 'user' }).id;
    await sessions.create({ id: 'caller', folderId, title: 'Caller', cwd: '/tmp' });
    const caller = kind === 'ui' ? { kind: 'ui' } as const : { kind: 'mcp', sessionId: 'caller', folderId, ...(kind === 'assistant' ? { toolSet: 'assistant' as const } : {}) } as const;
    const result = await service.start({ source }, caller);
    const expected = source.includes('#') || (source === 'DEMO-2' && kind === 'assistant') ? 'external' : kind === 'ui' ? 'user' : kind;
    expect(tree.get(result.folderId)?.titleSource, source).toBe(expected);
    expect(commands.invoke).toHaveBeenCalledWith('session_create', expect.objectContaining({ titleSource: expected }), { kind: 'ui' }, undefined);
  }
});
