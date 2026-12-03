import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RefusedRootsLayout } from '../mounts/refusedRoots';
import { NodeNoteFiles } from './NodeNoteFiles';
import { NOTE_BODY_MAX } from './types';

/** Whether the volume of the temporary directory treats names that differ in case as one name, as the default volume of a Mac does. */
const caseInsensitive = ((): boolean => {
  const probe = realpathSync(mkdtempSync(join(tmpdir(), 'node-note-case-')));
  try {
    writeFileSync(join(probe, 'Probe'), '');
    return readdirSync(probe).length === 1 && statSync(join(probe, 'pROBE'), { throwIfNoEntry: false }) !== undefined;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/** Whether the volume of the temporary directory finds a name in another Unicode normalization, as APFS does. */
const normalizationInsensitive = ((): boolean => {
  const probe = realpathSync(mkdtempSync(join(tmpdir(), 'node-note-nfc-')));
  try {
    mkdirSync(join(probe, 'cafe\u0301'));
    return statSync(join(probe, 'caf\u00e9'), { throwIfNoEntry: false }) !== undefined;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

let root: string;
let notes: string;
let protectedDir: string;
let outside: string;
let layout: RefusedRootsLayout;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'node-note-files-')));
  notes = join(root, 'notes');
  protectedDir = join(root, 'app');
  outside = join(root, 'outside');
  for (const dir of [notes, protectedDir, outside]) mkdirSync(dir);
  layout = { home: join(root, 'home'), protectedPaths: [protectedDir, join(protectedDir, '..', 'app')], fileNoteDirs: [join(protectedDir, 'notes')] };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const files = (hooks: { beforeRename?: () => void } = {}): NodeNoteFiles => new NodeNoteFiles({ layout: () => layout, ...hooks });
const names = (dir: string): string[] => readdirSync(dir).sort();

describe('NodeNoteFiles write', () => {
  it('creates a file with the text and answers its real path and stamp, leaving no temporary file', async () => {
    const result = await files().write(join(notes, 'a.md'), 'hello ä', { overwrite: false });
    expect(result.ok && result.realPath, 'the real path').toBe(join(notes, 'a.md'));
    expect(readFileSync(join(notes, 'a.md'), 'utf8'), 'the text on disk').toBe('hello ä');
    expect(result.ok && result.stamp, 'size in bytes and the modification time of the file').toMatchObject({ size: 8, mtimeMs: statSync(join(notes, 'a.md')).mtimeMs });
    expect(names(notes), 'no temporary file is left').toEqual(['a.md']);
  });

  it('answers the real path of a target that lies behind a link to its directory', async () => {
    symlinkSync(notes, join(root, 'via-link'));
    const result = await files().write(join(root, 'via-link', 'b.md'), 'x', { overwrite: false });
    expect(result.ok && result.realPath, 'the stored path is the real one').toBe(join(notes, 'b.md'));
  });

  it('refuses an existing target without the overwrite and replaces it with it, keeping the mode', async () => {
    writeFileSync(join(notes, 'a.md'), 'old');
    chmodSync(join(notes, 'a.md'), 0o640);
    expect(await files().write(join(notes, 'a.md'), 'new', { overwrite: false }), 'no overwrite').toEqual({ ok: false, reason: 'exists' });
    expect(readFileSync(join(notes, 'a.md'), 'utf8'), 'the file is untouched').toBe('old');
    expect((await files().write(join(notes, 'a.md'), 'new', { overwrite: true })).ok, 'with the overwrite').toBe(true);
    expect(readFileSync(join(notes, 'a.md'), 'utf8'), 'replaced').toBe('new');
    expect(statSync(join(notes, 'a.md')).mode & 0o777, 'the old mode').toBe(0o640);
  });

  it('replaces a link at the target and never writes through it', async () => {
    writeFileSync(join(outside, 'victim.md'), 'victim');
    symlinkSync(join(outside, 'victim.md'), join(notes, 'link.md'));
    const result = await files().write(join(notes, 'link.md'), 'mine', { overwrite: true });
    expect(result.ok, 'written').toBe(true);
    expect(readFileSync(join(outside, 'victim.md'), 'utf8'), 'the file behind the link is untouched').toBe('victim');
    expect(statSync(join(notes, 'link.md')).isFile(), 'the link was replaced by a file').toBe(true);
    expect(readFileSync(join(notes, 'link.md'), 'utf8'), 'with the text').toBe('mine');
    expect(await files().write(join(notes, 'link.md'), 'x', { overwrite: false }), 'a link counts as existing').toEqual({ ok: false, reason: 'exists' });
  });

  it('answers a conflict when the stamp differs, and writes when it matches', async () => {
    const first = await files().write(join(notes, 'a.md'), 'one', { overwrite: false });
    if (!first.ok) throw new Error('write');
    expect((await files().write(join(notes, 'a.md'), 'two', { overwrite: true, expected: first.stamp })).ok, 'the stamp matches').toBe(true);
    writeFileSync(join(notes, 'a.md'), 'by another program');
    expect(await files().write(join(notes, 'a.md'), 'three', { overwrite: true, expected: first.stamp }), 'the file changed').toEqual({ ok: false, reason: 'conflict' });
    expect(readFileSync(join(notes, 'a.md'), 'utf8'), 'the other program\'s text stays').toBe('by another program');
    rmSync(join(notes, 'a.md'));
    expect(await files().write(join(notes, 'a.md'), 'four', { overwrite: true, expected: first.stamp }), 'the file is gone').toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses targets in protected places, relative and odd paths, and a missing directory', async () => {
    expect(await files().write(join(protectedDir, 'x.md'), 'x', { overwrite: false }), 'inside a protected path').toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    expect(names(protectedDir), 'nothing was written there').toEqual([]);
    mkdirSync(join(protectedDir, 'notes'));
    expect((await files().write(join(protectedDir, 'notes', 'ok.md'), 'x', { overwrite: false })).ok, 'the notes directory of the profile is allowed').toBe(true);
    symlinkSync(protectedDir, join(root, 'to-app'));
    expect(await files().write(join(root, 'to-app', 'y.md'), 'x', { overwrite: false }), 'a link into a protected path').toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    for (const path of ['relative.md', `${notes}/`, join(notes, '..'), `${notes}/a\u0000b.md`]) expect(await files().write(path, 'x', { overwrite: false }), JSON.stringify(path)).toMatchObject({ ok: false, reason: 'refused' });
    expect(await files().write(join(root, 'nowhere', 'a.md'), 'x', { overwrite: false }), 'a directory that does not exist').toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses a directory as the target', async () => {
    mkdirSync(join(notes, 'dir.md'));
    expect(await files().write(join(notes, 'dir.md'), 'x', { overwrite: true }), 'a directory').toEqual({ ok: false, reason: 'refused', refusal: 'directory' });
  });

  it.skipIf(!caseInsensitive)('takes the spelling of an existing name that the directory lists, so the stored path is the name of the file', async () => {
    writeFileSync(join(notes, 'Plan.md'), 'old');
    const result = await files().write(join(notes, 'plan.md'), 'new', { overwrite: true });
    expect(result.ok && result.realPath, 'the real path has the spelling on disk').toBe(join(notes, 'Plan.md'));
    expect(names(notes), 'no second file and no temporary file').toEqual(['Plan.md']);
    expect(readFileSync(join(notes, 'Plan.md'), 'utf8'), 'the text on disk').toBe('new');
    const reread = await files().read(result.ok ? result.realPath : '');
    expect(reread.ok && reread.realPath, 'a read answers the same path, so the note is not taken for a link').toBe(join(notes, 'Plan.md'));
  });

  it('refuses a protected file name in any case, for a file that does not exist yet and for one that does', async () => {
    layout = { ...layout, protectedPaths: [...layout.protectedPaths, join(notes, '.netrc')] };
    for (const name of ['.netrc', '.NETRC', '.NetRC']) {
      expect(await files().write(join(notes, name), 'note text', { overwrite: false }), `${name} as a new file`).toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    }
    expect(names(notes), 'nothing was created').toEqual([]);
    writeFileSync(join(notes, '.netrc'), 'machine x');
    for (const name of ['.netrc', '.NETRC', '.NetRC']) {
      expect(await files().write(join(notes, name), 'note text', { overwrite: true }), `${name} over the existing file`).toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    }
    expect(readFileSync(join(notes, '.netrc'), 'utf8'), 'the protected file is untouched').toBe('machine x');
    expect(names(notes), 'no temporary file is left').toEqual(['.netrc']);
  });

  it.skipIf(!caseInsensitive)('refuses a read of a protected file by a name in another case', async () => {
    layout = { ...layout, protectedPaths: [...layout.protectedPaths, join(notes, '.netrc')] };
    writeFileSync(join(notes, '.netrc'), 'machine x');
    expect(await files().read(join(notes, '.NETRC')), 'another spelling of a protected name').toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
  });

  it.skipIf(!normalizationInsensitive)('refuses a write and a read in a protected directory that the layout names composed and the disk holds decomposed', async () => {
    const composed = join(root, 'caf\u00e9');
    const decomposed = join(root, 'cafe\u0301');
    layout = { ...layout, protectedPaths: [...layout.protectedPaths, composed] };
    mkdirSync(decomposed);
    writeFileSync(join(decomposed, 'secret.md'), 'secret');
    for (const [label, directory] of [['composed', composed], ['decomposed', decomposed]] as const) {
      expect(await files().write(join(directory, 'secret.md'), 'note text', { overwrite: true }), `a write by the ${label} name`).toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
      expect(await files().write(join(directory, 'new.md'), 'note text', { overwrite: false }), `a new file by the ${label} name`).toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
      expect(await files().read(join(directory, 'secret.md')), `a read by the ${label} name`).toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    }
    expect(readFileSync(join(decomposed, 'secret.md'), 'utf8'), 'the protected file is untouched').toBe('secret');
    expect(names(decomposed), 'nothing was created').toEqual(['secret.md']);
  });

  it('refuses the write when the directory is swapped for a link to another place before the rename, and leaves no temporary file there', async () => {
    const swapped = files({
      beforeRename: () => {
        rmSync(join(root, 'work'), { recursive: true });
        symlinkSync(outside, join(root, 'work'));
      },
    });
    mkdirSync(join(root, 'work'));
    expect(await swapped.write(join(root, 'work', 'a.md'), 'x', { overwrite: true }), 'the directory changed').toEqual({ ok: false, reason: 'refused', refusal: 'unstable' });
    expect(names(outside), 'nothing landed in the other place').toEqual([]);
  });

  it('exclusive creation: a second writer to a new name does not replace the first', async () => {
    const [one, two] = await Promise.all([files().write(join(notes, 'race.md'), 'one', { overwrite: false }), files().write(join(notes, 'race.md'), 'two', { overwrite: false })]);
    expect([one.ok, two.ok].sort(), 'one wins, one is told the file exists').toEqual([false, true]);
    expect([one, two].find((result) => !result.ok), 'the loser').toEqual({ ok: false, reason: 'exists' });
    expect(names(notes), 'no temporary file is left').toEqual(['race.md']);
  });
});

describe('NodeNoteFiles read', () => {
  it('reads the text with the stamp of the file and its real path', async () => {
    writeFileSync(join(notes, 'a.md'), 'text ö');
    const result = await files().read(join(notes, 'a.md'));
    expect(result, 'text, real path and stamp').toMatchObject({ ok: true, text: 'text ö', realPath: join(notes, 'a.md'), stamp: { size: 7, mtimeMs: statSync(join(notes, 'a.md')).mtimeMs } });
  });

  it('reports a file behind a link by the real path of the file, so the note can tell that its path became a link', async () => {
    writeFileSync(join(outside, 'target.md'), 'target');
    symlinkSync(join(outside, 'target.md'), join(notes, 'link.md'));
    const result = await files().read(join(notes, 'link.md'));
    expect(result.ok && result.realPath, 'the real path differs from the one asked for').toBe(join(outside, 'target.md'));
  });

  it('answers missing for a file that is gone and refused for protected places, directories, binary and non-UTF-8 content and files that are too large', async () => {
    expect(await files().read(join(notes, 'gone.md')), 'missing').toEqual({ ok: false, reason: 'missing' });
    writeFileSync(join(protectedDir, 's.md'), 'secret');
    expect(await files().read(join(protectedDir, 's.md')), 'a protected place').toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    symlinkSync(join(protectedDir, 's.md'), join(notes, 'to-secret.md'));
    expect(await files().read(join(notes, 'to-secret.md')), 'a link into a protected place').toEqual({ ok: false, reason: 'refused', refusal: 'protected' });
    mkdirSync(join(notes, 'dir.md'));
    expect(await files().read(join(notes, 'dir.md')), 'a directory').toEqual({ ok: false, reason: 'refused', refusal: 'directory' });
    writeFileSync(join(notes, 'nul.md'), Buffer.from([0x61, 0, 0x62]));
    expect(await files().read(join(notes, 'nul.md')), 'a NUL byte').toEqual({ ok: false, reason: 'refused', refusal: 'binary' });
    writeFileSync(join(notes, 'latin1.md'), Buffer.from([0xe4, 0xf6]));
    expect(await files().read(join(notes, 'latin1.md')), 'bytes that are no UTF-8').toEqual({ ok: false, reason: 'refused', refusal: 'not_utf8' });
    writeFileSync(join(notes, 'big.md'), 'x'.repeat(NOTE_BODY_MAX + 1));
    expect(await files().read(join(notes, 'big.md')), 'more characters than a note holds').toEqual({ ok: false, reason: 'refused', refusal: 'too_large' });
    const small = new NodeNoteFiles({ layout: () => layout, maxBytes: 4 });
    writeFileSync(join(notes, 'five.md'), '12345');
    expect(await small.read(join(notes, 'five.md')), 'above the byte limit').toEqual({ ok: false, reason: 'refused', refusal: 'too_large' });
    expect(await files().read('relative.md'), 'a relative path').toEqual({ ok: false, reason: 'refused' });
  });

  it('tells a pipe and a device from other files that cannot be read, without waiting for a writer', async () => {
    execFileSync('/usr/bin/mkfifo', [join(notes, 'pipe.md')]);
    expect(await files().read(join(notes, 'pipe.md')), 'a named pipe').toEqual({ ok: false, reason: 'refused', refusal: 'pipe' });
    expect(await files().read('/dev/zero'), 'a character device').toEqual({ ok: false, reason: 'refused', refusal: 'device' });
  });

  describe('a file with more than one name', () => {
    const secret = (): string => {
      writeFileSync(join(outside, 'cred'), 'secret credential');
      return join(outside, 'cred');
    };

    it('is refused for a read the app starts, unless it is the file stored for the note, and accepted for the user\'s own choice', async () => {
      linkSync(secret(), join(notes, 'innocent.md'));
      const refused = await files().read(join(notes, 'innocent.md'), { trusted: {} });
      expect(refused, 'a hard link to another file, without a stored identity').toEqual({ ok: false, reason: 'refused', refusal: 'hard_link' });
      const other = statSync(join(outside, 'cred'));
      expect(await files().read(join(notes, 'innocent.md'), { trusted: { dev: other.dev, ino: other.ino + 1 } }), 'the stored identity is another file').toEqual({ ok: false, reason: 'refused', refusal: 'hard_link' });
      const chosen = await files().read(join(notes, 'innocent.md'));
      expect(chosen.ok && chosen.text, 'a read without the trusted identity is the user\'s choice of a file').toBe('secret credential');
      expect(chosen.ok && [chosen.stamp.dev, chosen.stamp.ino], 'it answers the identity to store').toEqual([other.dev, other.ino]);
      const remembered = await files().read(join(notes, 'innocent.md'), { trusted: { dev: other.dev, ino: other.ino } });
      expect(remembered.ok && remembered.text, 'a file that has two names by the user\'s choice keeps working').toBe('secret credential');
    });

    it('lets a file with one name pass whatever identity is stored, since an editor that saves by rename gives it a new inode', async () => {
      writeFileSync(join(notes, 'a.md'), 'one');
      expect((await files().read(join(notes, 'a.md'), { trusted: { dev: 1, ino: 2 } })).ok, 'one name').toBe(true);
    });

    it('is refused for the write\'s own check of the file it replaces', async () => {
      const other = secret();
      const first = await files().write(join(notes, 'a.md'), 'one', { overwrite: false });
      if (!first.ok) throw new Error('write');
      rmSync(join(notes, 'a.md'));
      linkSync(other, join(notes, 'a.md'));
      expect(await files().write(join(notes, 'a.md'), 'two', { overwrite: true, expected: first.stamp }), 'the file is another one with two names').toEqual({ ok: false, reason: 'refused', refusal: 'hard_link' });
      expect(readFileSync(join(outside, 'cred'), 'utf8'), 'the other name is untouched').toBe('secret credential');
    });

    it('answers the identity of the file a write made, which a later read accepts', async () => {
      const written = await files().write(join(notes, 'a.md'), 'one', { overwrite: false });
      if (!written.ok) throw new Error('write');
      const stat = statSync(join(notes, 'a.md'));
      expect([written.stamp.dev, written.stamp.ino], 'the file that landed').toEqual([stat.dev, stat.ino]);
      renameSync(join(notes, 'a.md'), join(notes, 'b.md'));
      expect((await files().read(join(notes, 'b.md'), { trusted: { dev: stat.dev, ino: stat.ino } })).ok, 'a renamed file is the same file').toBe(true);
    });
  });

  it('leaves a byte order mark out of the text and hashes the bytes', async () => {
    writeFileSync(join(notes, 'bom.md'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi')]));
    const result = await files().read(join(notes, 'bom.md'));
    expect(result.ok && [result.text, result.stamp.size], 'the text without the mark, the size with it').toEqual(['hi', 5]);
  });
});
