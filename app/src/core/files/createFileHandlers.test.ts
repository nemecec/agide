import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { CommandResult } from '../commands/types';
import { registerFileCommands } from './commands';
import { createFileHandlers } from './createFileHandlers';
import { FileError, type FileRootRef, type FileService } from './types';

const root: FileRootRef = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };
const sha = 'a'.repeat(64);

function setup(overrides: Partial<FileService> = {}) {
  const calls: unknown[][] = [];
  const service = {
    listDir: async (...args: unknown[]) => (calls.push(['listDir', ...args]), { entries: [], truncated: false }),
    read: async (...args: unknown[]) => (calls.push(['read', ...args]), { path: 'a.ts' }),
    write: async (...args: unknown[]) => (calls.push(['write', ...args]), { status: 'saved', sha256: sha, blobId: 'b'.repeat(40) }),
    watch: (...args: unknown[]) => (calls.push(['watch', ...args]), { token: 'fw_1' }),
    unwatch: (...args: unknown[]) => void calls.push(['unwatch', ...args]),
    userEdits: (...args: unknown[]) => (calls.push(['userEdits', ...args]), []),
    ...overrides,
  } as unknown as FileService;
  const registry = new CommandRegistry();
  registerFileCommands(registry, createFileHandlers(service));
  const run = (id: string, input: unknown): Promise<CommandResult> => registry.invoke(id, input, { kind: 'ui' });
  return { calls, run };
}

describe('createFileHandlers', () => {
  it('passes each command to the service with its parsed input', async () => {
    const { calls, run } = setup();
    expect(await run('file_list_dir', { root }), 'listing the root without a path or the switch').toMatchObject({ ok: true });
    await run('file_list_dir', { root, path: 'src', showHidden: true });
    await run('file_read', { root, path: 'src/a.ts' });
    await run('file_write', { root, path: 'src/a.ts', text: 'x', expectedSha256: sha });
    expect(await run('file_watch', { root, path: 'src/a.ts' }), 'a watch answers with its token').toEqual({ ok: true, value: { token: 'fw_1' } });
    expect(await run('file_unwatch', { token: 'fw_1' }), 'an unwatch answers with an empty object').toEqual({ ok: true, value: {} });
    expect(await run('file_user_edits', { swarmId: 'sw1', agent: 'worker' }), 'no edits yet').toEqual({ ok: true, value: [] });
    expect(calls, 'the service saw what the commands carried').toEqual([
      ['listDir', root, '', { showHidden: false }],
      ['listDir', root, 'src', { showHidden: true }],
      ['read', root, 'src/a.ts'],
      ['write', root, 'src/a.ts', 'x', sha],
      ['watch', root, 'src/a.ts'],
      ['unwatch', 'fw_1'],
      ['userEdits', 'sw1', 'worker'],
    ]);
  });

  it('answers a conflict as a value and a refusal as an error with the reason in its details', async () => {
    const conflict = { status: 'conflict', current: { sha256: sha, mtimeMs: 5 } };
    const { run } = setup({
      write: async () => conflict,
      read: async () => {
        throw new FileError('refused', 'the agent is working', 'agent_working');
      },
      listDir: async () => {
        throw new FileError('not_found', 'no worktree');
      },
    } as unknown as Partial<FileService>);
    expect(await run('file_write', { root, path: 'a', text: 'x', expectedSha256: sha }), 'a conflict is no error').toEqual({ ok: true, value: conflict });
    expect(await run('file_read', { root, path: 'a' }), 'the reason travels').toEqual({ ok: false, error: { code: 'refused', message: 'the agent is working', details: { reason: 'agent_working' } } });
    expect(await run('file_list_dir', { root }), 'an error without a reason has no details').toEqual({ ok: false, error: { code: 'not_found', message: 'no worktree' } });
  });

  it('does not turn a failure of another kind into a file error', async () => {
    const { run } = setup({
      read: async () => {
        throw new Error('disk on fire');
      },
    } as unknown as Partial<FileService>);
    const result = await run('file_read', { root, path: 'a' });
    expect(result.ok === false && result.error.code, 'an unexpected failure is a failed command').toBe('failed');
  });

  it('refuses an input that names an absolute path in the root or no hash for a write', async () => {
    const { calls, run } = setup();
    expect((await run('file_read', { root: { kind: 'mount', mountId: 'm1', path: '/etc' }, path: 'a' })).ok, 'a root with a path of its own').toBe(false);
    expect((await run('file_write', { root, path: 'a', text: 'x' })).ok, 'a write without the hash').toBe(false);
    expect(calls, 'the service was not reached').toEqual([]);
  });
});
