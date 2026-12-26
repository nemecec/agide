import { expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller } from '../commands/types';
import { FILE_COMMANDS, registerFileCommands, type FileCommandId } from './commands';
import { createFileHandlers } from './createFileHandlers';
import type { FileService } from './types';

/** The file commands reach every mount and every worktree of the app, in any folder, so no agent may call one. */

const mountRoot = { kind: 'mount', mountId: 'm1' };
const worktree = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };
const INPUTS: Readonly<Record<FileCommandId, object>> = {
  file_list_dir: { root: mountRoot },
  file_read: { root: worktree, path: 'a.md' },
  file_write: { root: mountRoot, path: 'a.md', text: 'x', expectedSha256: '0'.repeat(64) },
  file_watch: { root: worktree, path: 'a.md' },
  file_unwatch: { token: 't1' },
  file_user_edits: { swarmId: 'sw1', agent: 'worker' },
};

it('answers an agent that calls a file command with not_found and never asks the file service, while the user gets the answer', async () => {
  const asked: string[] = [];
  const service = new Proxy({} as FileService, {
    get: (_target, method) => () => {
      asked.push(String(method));
      return {};
    },
  });
  const registry = new CommandRegistry();
  registerFileCommands(registry, createFileHandlers(service));
  expect(Object.keys(INPUTS).sort(), 'an input for every file command').toEqual(Object.keys(FILE_COMMANDS).sort());
  const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };
  for (const [id, input] of Object.entries(INPUTS)) expect(await registry.invoke(id, input, agent), id).toEqual({ ok: false, error: { code: 'not_found', message: `no command ${id}` } });
  expect(asked, 'the file service was not asked for an agent').toEqual([]);
  for (const [id, input] of Object.entries(INPUTS)) expect((await registry.invoke(id, input, { kind: 'ui' })).ok, `${id} for the user`).toBe(true);
  expect(asked, 'each command of the user reaches the service').toEqual(['listDir', 'read', 'write', 'watch', 'unwatch', 'userEdits']);
});
