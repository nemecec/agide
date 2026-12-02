import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, ui } from './notesTestKit';

/**
 * The thread commands of the review module before and after w-threads. Owner: w-threads, which replaces the `not_built` row
 * with the tests of the blob reader and the handler of `review_file_text`. The cases that no builder changes are in
 * `editorModuleGraph.test.ts`.
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-threads-'));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('review_file_text before w-threads', () => {
  it('answers not_built', async () => {
    app = await startAppModules({ dataDir: dir });
    const input = { changesetId: 'cs_0123456789abcdef', file: 0, side: 'new' };
    expect(await codeOf(app, 'review_file_text', input, ui), 'review_file_text is not built yet').toBe('not_built');
  });
});
