import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeNoteFiles } from './NodeNoteFiles';
import type { NoteFileStamp } from './types';

let root: string;
let path: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'node-note-mark-')));
  path = join(root, 'a.md');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const files = new NodeNoteFiles({ layout: () => ({ home: '/nowhere', protectedPaths: [], fileNoteDirs: [] }) });
const read = async (): Promise<{ text: string; stamp: NoteFileStamp }> => {
  const result = await files.read(path);
  if (!result.ok) throw new Error(`the read is refused: ${result.reason}`);
  return result;
};

describe('the byte order mark of a note file', () => {
  it.each([
    ['a byte order mark', '\uFEFFhi\r\n', '\uFEFFhi there\r\n'],
    ['two byte order marks', '\uFEFF\uFEFFhi\r\n', '\uFEFF\uFEFFhi there\r\n'],
    ['no byte order mark', 'hi\r\n', 'hi there\r\n'],
  ])('stays over saves of a file with %s', async (_name, before, after) => {
    writeFileSync(path, before);
    const opened = await read();
    const saved = await files.write(path, opened.text.replace('hi', 'hi there'), { overwrite: true, expected: opened.stamp });
    const bytes = readFileSync(path);
    expect(bytes.toString('utf8'), 'the bytes of the file').toBe(after);
    expect(saved.ok && saved.stamp, 'the stamp of the bytes').toMatchObject({ sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
    const again = await files.write(path, opened.text, { overwrite: true, expected: (saved as { stamp: NoteFileStamp }).stamp });
    expect([again.ok, readFileSync(path, 'utf8')], 'the next save fits the stamp and brings the bytes back').toEqual([true, before]);
  });

  it('goes with a file that a note replaces', async () => {
    writeFileSync(path, '\uFEFFold');
    await files.write(path, 'new', { overwrite: true });
    expect(readFileSync(path, 'utf8')).toBe('new');
  });
});
