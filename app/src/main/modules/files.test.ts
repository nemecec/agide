import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FILE_COMMANDS } from '../../core/files/commands';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, ui } from './notesTestKit';

/**
 * The files module before and after w-files. Owner: w-files, which replaces the `not_built` row with the tests of its
 * handlers. The cases that no builder changes (the order of modules, no tool for a file command) are in `editorModuleGraph.test.ts`.
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'files-module-'));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('the file commands before w-files', () => {
  it('answer not_built from every file command', async () => {
    app = await startAppModules({ dataDir: dir });
    const root = { kind: 'mount', mountId: 'm1' };
    const inputs: Record<string, unknown> = {
      file_list_dir: { root },
      file_read: { root, path: 'a.ts' },
      file_write: { root, path: 'a.ts', text: 'x', expectedSha256: 'a'.repeat(64) },
      file_watch: { root, path: 'a.ts' },
      file_unwatch: { token: 't' },
      file_user_edits: { swarmId: 'sw1', agent: 'worker' },
    };
    for (const id of Object.keys(FILE_COMMANDS)) expect(await codeOf(app, id, inputs[id], ui), `${id} is not built yet`).toBe('not_built');
  });
});
