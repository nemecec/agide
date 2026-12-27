import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { openTranscript, readTranscript } from './transcriptFiles';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, openSync: (...args: Parameters<typeof fs.openSync>) => {
    const [path, ...rest] = args;
    return fs.openSync(typeof path === 'string' ? path.replace(/MAIN\.jsonl\.gz$/, 'main.jsonl.gz') : path, ...rest);
  } };
});
afterEach(removeTempDirs);

it('rejects a case alias even when the file open accepts it', async () => {
  const root = tempDir('transcript-case');
  writeFileSync(join(root, 'main.jsonl.gz'), gzipSync('session'));
  const alias = join(root, 'MAIN.jsonl.gz');
  const opened = openTranscript(alias, [root]);
  expect(opened).toBeDefined();
  expect((await readTranscript(opened!, true)).entries).toEqual([{ role: 'raw', text: 'session' }]);
  const exact = openTranscript(alias, [root], true);
  if (exact) await readTranscript(exact, true);
  expect(exact).toBeUndefined();
});
