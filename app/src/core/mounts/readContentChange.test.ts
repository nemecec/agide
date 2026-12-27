import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { NodePathGuard } from './NodePathGuard';
import { NodeMountFixture } from './nodeMountFixture';
import type { MountRoot } from './types';

/** A file `note.txt` with the text `original` in a mount, and a guard that runs `change` after each time it read the file. */
async function openFile(change: (file: string, read: number) => void): Promise<{ readonly file: string; readonly root: MountRoot; readonly guard: NodePathGuard; readonly reads: () => number }> {
  const fixture = new NodeMountFixture();
  onTestFinished(() => fixture.dispose());
  const directory = fixture.root('read');
  const file = join(directory, 'note.txt');
  fixture.file(file, 'original');
  utimesSync(file, 1000, 1000);
  let reads = 0;
  const guard = new NodePathGuard({
    between: (step) => {
      if (step === 'read:after-read') change(file, (reads += 1));
    },
  });
  const identity = await guard.identity(directory);
  if (identity === undefined) throw new Error('the directory of the test is gone');
  return { file, root: { ...identity, showHidden: false }, guard, reads: () => reads };
}

const REPLACEMENTS = { 'the same size': ['replaced', 'original'], growing: ['a longer replacement', 'a much longer replacement', 'the longest replacement of all'], shrinking: ['shorter', 'short', 'tiny'] } as const;

it.each(['the same size', 'growing', 'shrinking'] as const)('refuses a file that is replaced in place during every read: %s', async (change) => {
  const { file, root, guard } = await openFile((path, read) => {
    writeFileSync(path, REPLACEMENTS[change][(read - 1) % REPLACEMENTS[change].length] as string);
    utimesSync(path, 2000, 2000);
  });
  const { ino } = statSync(file);
  expect(await guard.readText(root, 'note.txt', 1024), 'no read saw one state of the file').toEqual({ ok: false, reason: 'changed' });
  expect(statSync(file).ino, 'the file is the one that was opened').toBe(ino);
});

it('reads a file whose permissions or times change during the read, as an indexer or a backup changes them', async () => {
  const { file, root, guard, reads } = await openFile((path, read) => {
    if (read === 1) chmodSync(path, 0o600);
  });
  expect(await guard.readText(root, 'note.txt', 1024), 'the text did not change').toMatchObject({ ok: true, text: 'original', size: 8, mtimeMs: 1_000_000 });
  expect(reads(), 'a second read saw one state').toBe(2);
  expect(readFileSync(file, 'utf8'), 'the file stands').toBe('original');
});

it('reads the text of a program that saved the file in place during the read, with the time of that save', async () => {
  const { root, guard } = await openFile((path, read) => {
    if (read !== 1) return;
    writeFileSync(path, 'a longer text of the editor');
    utimesSync(path, 2000, 2000);
  });
  expect(await guard.readText(root, 'note.txt', 1024), 'the saved text and its time').toMatchObject({ ok: true, text: 'a longer text of the editor', size: 27, mtimeMs: 2_000_000 });
});

const growing = (path: string, read: number): void => appendFileSync(path, `\nline ${String(read)}`);

it('reads a log that grows during every read as it was at an earlier moment', async () => {
  const { root, guard, reads } = await openFile(growing);
  expect(await guard.readText(root, 'note.txt', 1024), 'the start of the file that two reads agree on').toMatchObject({ ok: true, text: 'original\nline 1', size: 15 });
  expect(reads(), 'the reads end').toBe(3);
});

it('does not replace a log that grows during every read, also when the writer knows the start that was read', async () => {
  const { file, root, guard } = await openFile(growing);
  const known = createHash('sha256').update('original\nline 1').digest('hex');
  expect(await guard.writeText(root, 'note.txt', 'mine', known, 1024), 'the file has more than that').toEqual({ ok: false, reason: 'conflict' });
  expect(readFileSync(file, 'utf8'), 'no line of the log is lost').toBe('original\nline 1\nline 2\nline 3');
});

it('replaces a file whose permissions change during the read before the write', async () => {
  const { file, root, guard } = await openFile((path, read) => {
    if (read === 1) chmodSync(path, 0o600);
  });
  const known = createHash('sha256').update('original').digest('hex');
  expect(await guard.writeText(root, 'note.txt', 'mine', known, 1024), 'the text is the one the writer knows').toMatchObject({ ok: true });
  expect(readFileSync(file, 'utf8'), 'the text of the writer').toBe('mine');
});

it('gives the whole earlier text of a file that an editor replaces by a rename at the end of the read, and a write meets the saved file as a conflict', async () => {
  const { file, root } = await openFile(() => undefined);
  /** Saves the file as editors do, after the last comparison of the first read. */
  const replacing = (): NodePathGuard => {
    let checks = 0;
    return new NodePathGuard({
      between: (step, real) => {
        if (step !== 'read:identity-checked' || (checks += 1) !== 2) return;
        writeFileSync(`${real}.other`, 'by the editor');
        renameSync(`${real}.other`, real);
      },
    });
  };
  expect(await replacing().readText(root, 'note.txt', 1024), 'the text that was open').toMatchObject({ ok: true, text: 'original' });
  const known = createHash('sha256').update('by the editor').digest('hex');
  expect(await replacing().writeText(root, 'note.txt', 'mine', known, 1024), 'the file is not the one that was hashed').toEqual({ ok: false, reason: 'conflict' });
  expect(readFileSync(file, 'utf8'), 'the text of the editor stays').toBe('by the editor');
});

it('refuses a log that grows past the size limit between two reads', async () => {
  const { root, guard } = await openFile((path) => appendFileSync(path, 'x'.repeat(20)));
  expect(await guard.readText(root, 'note.txt', 30), 'the second read is above the limit').toEqual({ ok: false, reason: 'too_large' });
});

it('returns text and its file stamp for an unchanged read', async () => {
  const { file, root, guard, reads } = await openFile(() => undefined);
  const result = await guard.readText(root, 'note.txt', 1024);
  expect(result, 'the text and its size').toMatchObject({ ok: true, text: 'original', size: 8 });
  expect(result.ok && result.mtimeMs, 'the time of the file').toBeCloseTo(statSync(file).mtimeMs, 3);
  expect(reads(), 'one read').toBe(1);
});

it('does not replace a line that a log got at the end of the second read, also when only permissions change after it', async () => {
  const { file, root, guard } = await openFile((path, read) => {
    if (read < 3) growing(path, read);
    else chmodSync(path, 0o600);
  });
  const known = createHash('sha256').update('original\nline 1').digest('hex');
  expect(await guard.writeText(root, 'note.txt', 'mine', known, 1024), 'the writer does not know the last line').toEqual({ ok: false, reason: 'conflict' });
  expect(readFileSync(file, 'utf8'), 'no line of the log is lost').toBe('original\nline 1\nline 2');
});

it('counts a change between two reads for neither of them', async () => {
  const { root, guard, reads } = await openFile((path, read) => {
    if (read !== 1) return;
    writeFileSync(path, 'half');
    setTimeout(() => writeFileSync(path, 'the whole text'), 10);
  });
  expect(await guard.readText(root, 'note.txt', 1024), 'the text that the save left').toMatchObject({ ok: true, text: 'the whole text' });
  expect(reads(), 'the second read saw one state').toBe(2);
});

it('gives the time of a file exactly as a listing gives it', async () => {
  const { file, root, guard } = await openFile(() => undefined);
  for (let step = 0; step < 40; step += 1) {
    const seconds = 1_798_383_127 + step * 1.0123457;
    utimesSync(file, seconds, seconds);
    const read = await guard.readText(root, 'note.txt', 1024);
    const listed = await guard.list(root, '');
    expect(read.ok && read.mtimeMs, `the time ${String(seconds)}`).toBe(listed.ok && listed.entries[0]?.mtimeMs);
  }
});

/** What a read answers for a log that has the text `original` and grows during every read, first by `whole` and `part`. */
async function growingBy(whole: Buffer, part: Buffer): Promise<{ readonly ok: boolean; readonly text?: string }> {
  const { root, guard } = await openFile((path, read) => appendFileSync(path, read === 1 ? Buffer.concat([whole, part]) : 'more'));
  return guard.readText(root, 'note.txt', 1024);
}

it.each([
  ['é', 1],
  ['€', 1],
  ['€', 2],
  ['😀', 1],
  ['😀', 2],
  ['😀', 3],
] as const)('reads a growing log up to its last whole character, as a program that writes blocks can end one inside a character: %s cut after byte %i', async (character, bytes) => {
  const text = (await growingBy(Buffer.from(' é'), Buffer.from(character).subarray(0, bytes))).text;
  expect(text, 'the text without the part of a character').toBe('original é');
});

it('refuses a growing log that is not text, also when only its end is cut', async () => {
  expect(await growingBy(Buffer.from([0xff, 0x61]), Buffer.from('é').subarray(0, 1)), 'a byte that no text has').toEqual({ ok: false, reason: 'binary' });
});
