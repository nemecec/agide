import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, truncateSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRoots, put, removeRoots, type Roots } from './fixtures/support';
import { reportLimits, type ReportLimits } from './limits';
import { ReadStopped, ReportRefused } from './refusal';
import { findReportFiles, nodeReportFs, openReportFile, readChunks, removeReportFiles, resolveRoots, type ReportFile, type ReportFs, type ReportRoot } from './reportFiles';

afterEach(() => removeRoots());

const never = (): null => null;

async function find(roots: Roots, globs: string[], patch: Partial<ReportLimits> = {}, fs: ReportFs = nodeReportFs, stop: () => string | null = never) {
  const resolved = await resolveRoots(fs, roots.checkout, roots.temp);
  const found = await findReportFiles(fs, resolved, globs, reportLimits(patch), stop);
  const names = found.files.map((file) => (file.root.path === roots.temp ? `temp:${relative(roots.temp, file.absolute)}` : relative(roots.checkout, file.absolute)));
  return { names, cut: found.cut };
}

/** The file system of the walk, recording every directory it lists. */
function listing(): { readonly fs: ReportFs; readonly listed: string[] } {
  const listed: string[] = [];
  return { listed, fs: { ...nodeReportFs, opendir: (path) => (listed.push(path), nodeReportFs.opendir(path)) } };
}

describe('finding the report files', () => {
  it('lists only the directory that the literal part of the glob names, not the rest of the checkout', async () => {
    const roots = makeRoots('literal');
    put(`${roots.checkout}/target/nextest/ci/a.xml`);
    put(`${roots.checkout}/target/nextest/ci/b.txt`);
    put(`${roots.checkout}/target/nextest/ci/deeper/c.xml`);
    put(`${roots.checkout}/target/debug/x`);
    put(`${roots.checkout}/node_modules/pkg/junit.xml`);
    const { fs, listed } = listing();
    expect((await find(roots, ['target/nextest/ci/*.xml'], {}, fs)).names, 'the xml file of that directory').toEqual(['target/nextest/ci/a.xml']);
    expect(listed.map((path) => relative(roots.checkout, path)), 'one directory listed').toEqual(['target/nextest/ci']);
  });

  it('walks below a double star and skips the directories that a literal part rules out', async () => {
    const roots = makeRoots('deep');
    put(`${roots.checkout}/src/a/report.xml`);
    put(`${roots.checkout}/src/a/b/report.xml`);
    put(`${roots.checkout}/src/report.xml`);
    put(`${roots.checkout}/lib/report.xml`);
    const { fs, listed } = listing();
    expect((await find(roots, ['src/**/report.xml'], {}, fs)).names, 'all depths below src, the files of a directory before its subdirectories').toEqual(['src/report.xml', 'src/a/report.xml', 'src/a/b/report.xml']);
    expect(listed.some((path) => path.endsWith('/lib')), 'lib is not listed').toBe(false);
  });

  it('prunes directories that a wildcard segment cannot match', async () => {
    const roots = makeRoots('prune');
    put(`${roots.checkout}/build/test-results/test/a.xml`);
    put(`${roots.checkout}/build/classes/x.xml`);
    put(`${roots.checkout}/build/test-results/test/nested/b.xml`);
    const { fs, listed } = listing();
    expect((await find(roots, ['build/test-*/*/*.xml'], {}, fs)).names, 'the one match').toEqual(['build/test-results/test/a.xml']);
    expect(listed.map((path) => relative(roots.checkout, path)), 'build, test-results and test are listed, classes and nested are not').toEqual(['build', 'build/test-results', 'build/test-results/test']);
  });

  it('anchors a glob without a slash at the root, so that the directories of the project are not walked', async () => {
    const roots = makeRoots('anchored');
    put(`${roots.checkout}/junit.xml`);
    put(`${roots.checkout}/a/b/junit.xml`);
    put(`${roots.checkout}/a/other.xml`);
    for (let index = 0; index < 60; index += 1) put(`${roots.checkout}/node_modules/p${index}/lib/junit.xml`);
    const { fs, listed } = listing();
    const found = await find(roots, ['junit.xml'], { walkEntries: 20 }, fs);
    expect(found.names, 'the file of the root only').toEqual(['junit.xml']);
    expect([found.cut, listed.map((path) => relative(roots.checkout, path))], 'the root is the one directory listed, and the entry limit is not reached').toEqual([null, ['']]);
    expect((await find(roots, ['./junit.xml'])).names, 'a leading ./ names the same file').toEqual(['junit.xml']);
    expect((await find(roots, ['*.xml'])).names, 'a wildcard without a slash stays at the root too').toEqual(['junit.xml']);
    const deep = await find(roots, ['**/junit.xml']);
    expect([deep.names.length, deep.names.includes('a/b/junit.xml')], 'a double star and a slash reach every depth').toEqual([62, true]);
    expect((await find(roots, ['./a/*.xml'])).names, 'the leading ./ is dropped before a directory').toEqual(['a/other.xml']);
  });

  it('matches brace alternatives, also when an alternative holds a slash', async () => {
    const roots = makeRoots('braces');
    for (const path of ['a/x.xml', 'b/x.xml', 'c/x.xml', 'one/two/r.xml', 'three/r.xml', 'one/r.xml', 'a/b.xml', 'c.xml']) put(join(roots.checkout, path));
    expect((await find(roots, ['{a,b}/x.xml'])).names, 'two directories').toEqual(['a/x.xml', 'b/x.xml']);
    expect((await find(roots, ['{one/two,three}/r.xml'])).names, 'a slash inside the braces').toEqual(['one/two/r.xml', 'three/r.xml']);
    expect((await find(roots, ['{a/b,c}.xml'])).names, 'braces only').toEqual(['c.xml', 'a/b.xml']);
  });

  it('reads the temporary directory for a $TMPDIR/ glob and only the checkout for any other', async () => {
    const roots = makeRoots('temp');
    put(`${roots.temp}/r/out.xml`);
    put(`${roots.checkout}/r/out.xml`);
    expect((await find(roots, ['$TMPDIR/r/*.xml'])).names, 'the temporary directory').toEqual(['temp:r/out.xml']);
    expect((await find(roots, ['r/*.xml'])).names, 'the checkout').toEqual(['r/out.xml']);
  });

  it('finds nothing for a glob that climbs out of the directory, whatever lies there', async () => {
    const roots = makeRoots('climb');
    put(`${roots.outside}/secret.xml`);
    const { fs, listed } = listing();
    expect((await find(roots, ['../outside/*.xml', 'a/../../outside/*.xml', '$TMPDIR/../outside/*.xml'], {}, fs)).names, 'nothing').toEqual([]);
    expect(listed, 'no directory listed').toEqual([]);
  });

  it('finds nothing for a root that is missing or is no directory', async () => {
    const roots = makeRoots('noroot');
    put(`${roots.outside}/file`);
    rmSync(roots.temp, { recursive: true });
    expect((await find({ ...roots, temp: join(roots.outside, 'file') }, ['$TMPDIR/*.xml'])).names, 'a file as root').toEqual([]);
    expect((await find(roots, ['$TMPDIR/*.xml'])).names, 'a missing root').toEqual([]);
    expect((await find({ ...roots, checkout: join(roots.outside, 'gone') }, ['*.xml'])).names, 'a missing checkout').toEqual([]);
  });

  it('never follows a link to a directory, in the literal part or below a double star', async () => {
    const roots = makeRoots('links');
    put(`${roots.outside}/a.xml`);
    symlinkSync(roots.outside, `${roots.checkout}/target`);
    mkdirSync(`${roots.checkout}/src`);
    symlinkSync(roots.outside, `${roots.checkout}/src/linked`);
    put(`${roots.checkout}/src/real/a.xml`);
    expect((await find(roots, ['target/*.xml'])).names, 'a link in the literal part').toEqual([]);
    expect((await find(roots, ['**/a.xml'])).names, 'a link below a double star is not entered').toEqual(['src/real/a.xml']);
  });

  it('offers a link to a file as a candidate, so that the checked open can refuse it', async () => {
    const roots = makeRoots('filelink');
    put(`${roots.outside}/a.xml`);
    mkdirSync(`${roots.checkout}/reports`);
    symlinkSync(`${roots.outside}/a.xml`, `${roots.checkout}/reports/j.xml`);
    expect((await find(roots, ['reports/*.xml'])).names, 'the link by its own name').toEqual(['reports/j.xml']);
  });

  it('lists a file once when two globs match it, and in the order of the names', async () => {
    const roots = makeRoots('order');
    for (const name of ['b.xml', 'a.xml', 'c.xml']) put(`${roots.checkout}/r/${name}`);
    expect((await find(roots, ['r/*.xml', 'r/a.xml', '**/c.xml'])).names, 'sorted and without repeats').toEqual(['r/a.xml', 'r/b.xml', 'r/c.xml']);
  });

  it('skips a directory that cannot be listed and goes on', async () => {
    const roots = makeRoots('unreadable');
    put(`${roots.checkout}/a/x.xml`);
    put(`${roots.checkout}/b/x.xml`);
    const fs: ReportFs = { ...nodeReportFs, opendir: (path) => (path.endsWith('/a') ? Promise.reject(new Error('EACCES')) : nodeReportFs.opendir(path)) };
    expect((await find(roots, ['*/x.xml'], {}, fs)).names, 'the readable directory').toEqual(['b/x.xml']);
  });

  it('ends the search at the entry limit and names it', async () => {
    const roots = makeRoots('entries');
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) put(`${roots.checkout}/r/${name}.xml`);
    const result = await find(roots, ['r/*.xml'], { walkEntries: 4 });
    expect(result.cut, 'the entry limit').toBe('the search for report files reached its entry limit');
    expect(result.names, 'the files of the counted entries').toEqual(['r/a.xml', 'r/b.xml', 'r/c.xml', 'r/d.xml']);
    expect((await find(roots, ['r/*.xml'], { walkEntries: 6 })).cut, 'six entries are within a limit of six').toBeNull();
  });

  it('counts the entries of all globs together and walks no glob after the limit', async () => {
    const roots = makeRoots('entrytotal');
    for (const name of ['a', 'b', 'c']) put(`${roots.checkout}/r/${name}.xml`);
    const { fs, listed } = listing();
    expect((await find(roots, ['r/a.xml', 'r/b.xml', 'r/c.xml'], { walkEntries: 5 }, fs)).cut, 'the second walk passes the limit').toBe('the search for report files reached its entry limit');
    expect(listed.length, 'the third glob is not walked').toBe(2);
  });

  it('enters directories down to the depth limit and names the limit when a match could lie deeper', async () => {
    const roots = makeRoots('depth');
    const nested = (levels: number): string => join(roots.checkout, ...Array.from({ length: levels }, () => 'd'), 'x.xml');
    put(nested(24));
    const found = await find(roots, ['**/x.xml']);
    expect([found.names.length, found.cut], 'twenty-four levels are entered').toEqual([1, null]);
    put(nested(25));
    expect((await find(roots, ['**/x.xml'])).cut, 'the twenty-fifth is not').toBe('the search for report files reached its depth limit');
    expect((await find(roots, ['**/x.xml'], { walkDepth: 2 })).cut, 'a smaller limit').toBe('the search for report files reached its depth limit');
  });

  it('goes on beside a directory that is too deep and names the limit at the end', async () => {
    const roots = makeRoots('depthbeside');
    put(join(roots.checkout, 'a', ...Array.from({ length: 25 }, () => 'd'), 'x.xml'));
    put(`${roots.checkout}/b/x.xml`);
    const result = await find(roots, ['**/x.xml']);
    expect(result.names, 'the file beside the deep directory is found').toEqual(['b/x.xml']);
    expect(result.cut, 'the depth limit is named').toBe('the search for report files reached its depth limit');
  });

  it('does not name the depth limit for a directory the glob could not match anyway', async () => {
    const roots = makeRoots('depthpruned');
    put(`${roots.checkout}/a/b/c/x`);
    expect((await find(roots, ['a/*.xml'], { walkDepth: 1 })).cut, 'a/b is pruned before the depth is looked at').toBeNull();
  });

  it('names the depth limit when the literal part of the glob is deeper than the walk may go', async () => {
    const roots = makeRoots('literaldepth');
    put(`${roots.checkout}/a/b/c/x.xml`);
    expect((await find(roots, ['a/b/c/*.xml'], { walkDepth: 2 })).cut, 'three literal directories').toBe('the search for report files reached its depth limit');
  });

  it('ends the search at the file limit and keeps the files up to it', async () => {
    const roots = makeRoots('files');
    for (let index = 0; index < 257; index += 1) put(`${roots.checkout}/r/f${String(index).padStart(3, '0')}.xml`);
    const result = await find(roots, ['r/*.xml']);
    expect(result.names.length, 'the files up to the limit').toBe(256);
    expect(result.cut, 'the file limit').toBe('more report files matched than the limit allows');
    expect((await find(roots, ['r/*.xml'], { files: 257 })).cut, 'a limit of 257 holds them all').toBeNull();
  });

  it('ends the search when the caller gives a reason', async () => {
    const roots = makeRoots('stop');
    put(`${roots.checkout}/a/x.xml`);
    put(`${roots.checkout}/b/x.xml`);
    expect((await find(roots, ['*/x.xml'], {}, nodeReportFs, () => 'enough')).cut, 'the reason is the cut').toBe('enough');
  });
});

describe('resolving the roots', () => {
  it('keeps the resolved path of a root that is reached through a link', async () => {
    const roots = makeRoots('resolve');
    symlinkSync(dirname(roots.checkout), `${roots.outside}/via`);
    const resolved = await resolveRoots(nodeReportFs, `${roots.outside}/via/checkout`, roots.temp);
    expect([resolved.checkout?.path, resolved.checkout?.real], 'the path as given and the real one').toEqual([`${roots.outside}/via/checkout`, roots.checkout]);
    symlinkSync(roots.checkout, `${roots.outside}/direct`);
    expect((await resolveRoots(nodeReportFs, `${roots.outside}/direct`, roots.temp)).checkout, 'a root that is itself a link is no root').toBeUndefined();
  });
});

async function rootOf(roots: Roots): Promise<ReportRoot> {
  const resolved = await resolveRoots(nodeReportFs, roots.checkout, roots.temp);
  return resolved.checkout!;
}

const fileIn = (root: ReportRoot, name: string): ReportFile => ({ root, absolute: join(root.path, name) });
const limits = reportLimits();

describe('the checked open', () => {
  it('opens a regular file with one link on the device of its root and answers its size', async () => {
    const roots = makeRoots('open');
    put(`${roots.checkout}/r/a.xml`, 'twelve bytes');
    const opened = await openReportFile(nodeReportFs, fileIn(await rootOf(roots), 'r/a.xml'), limits);
    try {
      expect(opened.size, 'the size from the descriptor').toBe(12);
    } finally {
      await opened.handle.close();
    }
  });

  const refused = async (roots: Roots, name: string, patch: Partial<ReportLimits> = {}, fs: ReportFs = nodeReportFs, root?: ReportRoot): Promise<string> => {
    try {
      const opened = await openReportFile(fs, fileIn(root ?? (await rootOf(roots)), name), reportLimits(patch));
      await opened.handle.close();
    } catch (error) {
      if (error instanceof ReportRefused) return error.rule;
      throw error;
    }
    return 'opened';
  };

  it('accepts a root whose resolved path ends with a separator', async () => {
    const roots = makeRoots('slash');
    put(`${roots.checkout}/a.xml`, 'x');
    const root = await rootOf(roots);
    expect(await refused(roots, 'a.xml', {}, nodeReportFs, { ...root, real: `${root.real}/` }), 'the file lies below the root').toBe('opened');
  });

  it('refuses a link to a file, a file that is gone and a file that cannot be opened', async () => {
    const roots = makeRoots('refuse1');
    put(`${roots.outside}/real.xml`, 'x');
    symlinkSync(`${roots.outside}/real.xml`, `${roots.checkout}/link.xml`);
    expect(await refused(roots, 'link.xml'), 'a link').toBe('a report file is a link');
    expect(await refused(roots, 'gone.xml'), 'a file that is gone').toBe('a report file could not be opened');
  });

  it('refuses a named pipe without blocking, a directory and a file with a second hard link', async () => {
    const roots = makeRoots('refuse2');
    execFileSync('mkfifo', [`${roots.checkout}/pipe.xml`]);
    mkdirSync(`${roots.checkout}/dir.xml`);
    put(`${roots.outside}/secret.xml`, 'secret');
    linkSync(`${roots.outside}/secret.xml`, `${roots.checkout}/hard.xml`);
    expect(await refused(roots, 'pipe.xml'), 'a named pipe').toBe('a report file is not a regular file');
    expect(await refused(roots, 'dir.xml'), 'a directory').toBe('a report file is not a regular file');
    expect(await refused(roots, 'hard.xml'), 'two names for one file').toBe('a report file has more than one hard link');
  });

  it('refuses a file on another device than its root', async () => {
    const roots = makeRoots('device');
    put(`${roots.checkout}/a.xml`, 'x');
    const root = await rootOf(roots);
    expect(await refused(roots, 'a.xml', {}, nodeReportFs, { ...root, device: root.device + 1n }), 'the root names another device').toBe('a report file is on another device');
  });

  it('refuses a file over the size limit and accepts one at it, also for a sparse file of the default limit', async () => {
    const roots = makeRoots('size');
    put(`${roots.checkout}/ten.xml`, '0123456789');
    put(`${roots.checkout}/eleven.xml`, '0123456789a');
    expect(await refused(roots, 'ten.xml', { fileBytes: 10 }), 'at the limit').toBe('opened');
    expect(await refused(roots, 'eleven.xml', { fileBytes: 10 }), 'one over').toBe('a report file is over the size limit');
    put(`${roots.checkout}/sparse.xml`);
    truncateSync(`${roots.checkout}/sparse.xml`, limits.fileBytes + 1);
    expect(await refused(roots, 'sparse.xml'), 'a sparse file one byte over the default limit').toBe('a report file is over the size limit');
    truncateSync(`${roots.checkout}/sparse.xml`, limits.fileBytes);
    expect(await refused(roots, 'sparse.xml'), 'at the default limit').toBe('opened');
  });

  it('refuses a file that a parent directory swapped for a link leads to, between the walk and the open', async () => {
    const roots = makeRoots('swap');
    put(`${roots.checkout}/reports/a.xml`, 'inside');
    put(`${roots.outside}/a.xml`, 'outside');
    const fs: ReportFs = {
      ...nodeReportFs,
      open: (path, flags) => {
        rmSync(`${roots.checkout}/reports`, { recursive: true });
        symlinkSync(roots.outside, `${roots.checkout}/reports`);
        return nodeReportFs.open(path, flags);
      },
    };
    expect(await refused(roots, 'reports/a.xml', {}, fs), 'the second resolve leaves the checkout').toBe('a report file lies outside the directory it belongs to');
  });

  it('refuses a file in a directory whose name only starts like the root', async () => {
    const roots = makeRoots('sibling');
    put(`${roots.checkout}/reports/a.xml`, 'inside');
    put(`${roots.checkout}-sibling/a.xml`, 'beside');
    const fs: ReportFs = {
      ...nodeReportFs,
      open: (path, flags) => {
        rmSync(`${roots.checkout}/reports`, { recursive: true });
        symlinkSync(`${roots.checkout}-sibling`, `${roots.checkout}/reports`);
        return nodeReportFs.open(path, flags);
      },
    };
    expect(await refused(roots, 'reports/a.xml', {}, fs), 'a path that shares the prefix of the root is not inside it').toBe('a report file lies outside the directory it belongs to');
  });

  it('refuses a file whose path cannot be resolved again, and one that is another file when it is looked at again', async () => {
    const roots = makeRoots('again');
    put(`${roots.checkout}/a.xml`, 'x');
    const gone: ReportFs = { ...nodeReportFs, realpath: (path) => (path.endsWith('a.xml') ? Promise.reject(new Error('ENOENT')) : nodeReportFs.realpath(path)) };
    expect(await refused(roots, 'a.xml', {}, gone), 'the path does not resolve').toBe('a report file lies outside the directory it belongs to');
    const other: ReportFs = { ...nodeReportFs, lstat: async (path) => (path.endsWith('a.xml') ? { ...(await nodeReportFs.lstat(path)), ino: 1n } : nodeReportFs.lstat(path)) };
    expect(await refused(roots, 'a.xml', {}, other), 'the inode differs').toBe('a report file changed between two looks at it');
    const otherDevice: ReportFs = { ...nodeReportFs, lstat: async (path) => (path.endsWith('a.xml') ? { ...(await nodeReportFs.lstat(path)), dev: (await nodeReportFs.lstat(path)).dev + 1n } : nodeReportFs.lstat(path)) };
    expect(await refused(roots, 'a.xml', {}, otherDevice), 'the device differs and the inode does not').toBe('a report file changed between two looks at it');
    const vanished: ReportFs = { ...nodeReportFs, lstat: (path) => (path.endsWith('a.xml') ? Promise.reject(new Error('ENOENT')) : nodeReportFs.lstat(path)) };
    expect(await refused(roots, 'a.xml', {}, vanished), 'the file is gone at the second look').toBe('a report file changed between two looks at it');
  });
});

describe('the chunks of a file', () => {
  const read = async (path: string, maxBytes: number, stop: () => string | null = never): Promise<Buffer> => {
    const handle = await open(path, 'r');
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of readChunks(handle, maxBytes, stop)) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    } finally {
      await handle.close();
    }
  };

  it('delivers the whole file in pieces and nothing for an empty file', async () => {
    const roots = makeRoots('chunks');
    const text = 'abcdefghij'.repeat(20_000);
    put(`${roots.checkout}/big.txt`, text);
    put(`${roots.checkout}/empty.txt`);
    expect((await read(`${roots.checkout}/big.txt`, text.length)).toString(), 'the bytes of a file larger than one chunk').toBe(text);
    expect((await read(`${roots.checkout}/empty.txt`, 10)).length, 'no bytes').toBe(0);
  });

  it('refuses a file that delivers more than it may', async () => {
    const roots = makeRoots('grow');
    put(`${roots.checkout}/a.txt`, '0123456789');
    await expect(read(`${roots.checkout}/a.txt`, 9), 'ten bytes against nine').rejects.toThrow(ReportRefused);
    expect((await read(`${roots.checkout}/a.txt`, 10)).length, 'ten bytes against ten').toBe(10);
  });

  it('ends the read with the reason the caller gives', async () => {
    const roots = makeRoots('stopped');
    put(`${roots.checkout}/a.txt`, 'x');
    await expect(read(`${roots.checkout}/a.txt`, 10, () => 'out of time'), 'a stop before the first read').rejects.toThrow(ReadStopped);
  });
});

describe('removing the report files', () => {
  async function remove(roots: Roots, globs: string[], patch: Partial<ReportLimits> = {}, fs: ReportFs = nodeReportFs, stop: () => string | null = never) {
    const resolved = await resolveRoots(fs, roots.checkout, roots.temp);
    return removeReportFiles(fs, resolved, globs, reportLimits(patch), stop);
  }

  const errno = (code: string): Error => Object.assign(new Error(code), { code });

  it('removes the files that the globs match and nothing else, also in the temporary directory', async () => {
    const roots = makeRoots('remove');
    for (const path of ['r/a.xml', 'r/b.xml', 'r/c.txt', 'r/deeper/d.xml', 'other/e.xml']) put(join(roots.checkout, path));
    mkdirSync(`${roots.checkout}/r/dir.xml`);
    put(`${roots.checkout}/r/dir.xml/inner.xml`);
    put(`${roots.temp}/t/out.xml`);
    expect(await remove(roots, ['r/*.xml', '$TMPDIR/t/*.xml']), 'three files removed, nothing left over').toEqual({ removed: 3, complete: true, reason: null });
    expect(['r/a.xml', 'r/b.xml'].map((path) => existsSync(join(roots.checkout, path))), 'the matches are gone').toEqual([false, false]);
    expect(existsSync(`${roots.temp}/t/out.xml`), 'the file of the temporary directory is gone').toBe(false);
    expect(['r/c.txt', 'r/deeper/d.xml', 'other/e.xml', 'r/dir.xml/inner.xml'].map((path) => existsSync(join(roots.checkout, path))), 'the others stay, and a directory is no match').toEqual([true, true, true, true]);
  });

  it('removes only the file of the root for a glob without a slash', async () => {
    const roots = makeRoots('removeroot');
    put(`${roots.checkout}/junit.xml`);
    put(`${roots.checkout}/node_modules/p/junit.xml`);
    expect((await remove(roots, ['junit.xml'])).removed, 'one file').toBe(1);
    expect([existsSync(`${roots.checkout}/junit.xml`), existsSync(`${roots.checkout}/node_modules/p/junit.xml`)], 'the file of a dependency stays').toEqual([false, true]);
    expect((await remove(roots, ['**/junit.xml'])).removed, 'a double star reaches it').toBe(1);
  });

  it('removes a link that has a matching name and never the file or directory it leads to', async () => {
    const roots = makeRoots('removelink');
    put(`${roots.outside}/secret.xml`, 'secret');
    put(`${roots.outside}/dir/inner.xml`, 'inner');
    mkdirSync(`${roots.checkout}/r`);
    symlinkSync(`${roots.outside}/secret.xml`, `${roots.checkout}/r/file.xml`);
    symlinkSync(`${roots.outside}/dir`, `${roots.checkout}/r/dir.xml`);
    symlinkSync(roots.outside, `${roots.checkout}/linked`);
    expect(await remove(roots, ['r/*.xml', '**/inner.xml', '**/secret.xml']), 'the two links removed, the linked directory not entered').toEqual({ removed: 2, complete: true, reason: null });
    expect([existsSync(`${roots.checkout}/r/file.xml`), existsSync(`${roots.checkout}/r/dir.xml`)], 'the links are gone').toEqual([false, false]);
    expect([existsSync(`${roots.outside}/secret.xml`), existsSync(`${roots.outside}/dir/inner.xml`)], 'what they led to stays').toEqual([true, true]);
  });

  it('has no limit on the number of files, only on the walk', async () => {
    const roots = makeRoots('removemany');
    for (const name of ['a', 'b', 'c', 'd', 'e']) put(`${roots.checkout}/r/${name}.xml`);
    expect(await remove(roots, ['r/*.xml'], { files: 2 }), 'five files against a file limit of two').toEqual({ removed: 5, complete: true, reason: null });
  });

  it('is incomplete when the walk reaches its entry limit, and names it', async () => {
    const roots = makeRoots('removeentries');
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) put(`${roots.checkout}/r/${name}.xml`);
    expect(await remove(roots, ['r/*.xml'], { walkEntries: 4 }), 'the files of the counted entries are removed and the rest stay').toEqual({ removed: 4, complete: false, reason: 'the search for report files reached its entry limit' });
    expect([existsSync(`${roots.checkout}/r/e.xml`), existsSync(`${roots.checkout}/r/f.xml`)], 'the files past the limit are left in place').toEqual([true, true]);
  });

  it('is incomplete when a directory that a glob could match is below the depth limit', async () => {
    const roots = makeRoots('removedepth');
    put(join(roots.checkout, ...Array.from({ length: 25 }, () => 'd'), 'x.xml'));
    put(`${roots.checkout}/b/x.xml`);
    expect(await remove(roots, ['**/x.xml']), 'the file beside is removed, the deep one is not reached').toEqual({ removed: 1, complete: false, reason: 'the search for report files reached its depth limit' });
  });

  it('is incomplete when the caller ends the walk', async () => {
    const roots = makeRoots('removestop');
    put(`${roots.checkout}/a/x.xml`);
    expect(await remove(roots, ['*/x.xml'], {}, nodeReportFs, () => 'enough'), 'nothing removed, the reason is given').toEqual({ removed: 0, complete: false, reason: 'enough' });
  });

  it('is incomplete when a file cannot be removed, and removes the others', async () => {
    const roots = makeRoots('removefail');
    for (const name of ['a', 'b', 'c']) put(`${roots.checkout}/r/${name}.xml`);
    const fs: ReportFs = { ...nodeReportFs, unlink: (path) => (path.endsWith('b.xml') ? Promise.reject(errno('EACCES')) : nodeReportFs.unlink(path)) };
    expect(await remove(roots, ['r/*.xml'], {}, fs), 'two of three').toEqual({ removed: 2, complete: false, reason: 'a report file could not be removed' });
    expect(existsSync(`${roots.checkout}/r/b.xml`), 'the file that failed is left in place').toBe(true);
  });

  it('counts a file that is gone when it is removed as no failure', async () => {
    const roots = makeRoots('removegone');
    put(`${roots.checkout}/r/a.xml`);
    const fs: ReportFs = { ...nodeReportFs, unlink: () => Promise.reject(errno('ENOENT')) };
    expect(await remove(roots, ['r/*.xml'], {}, fs), 'the call removed nothing, and nothing is left').toEqual({ removed: 0, complete: true, reason: null });
  });

  it('removes nothing through a directory that is swapped for a link after the walk listed it', async () => {
    const roots = makeRoots('removeswap');
    put(`${roots.checkout}/a/x.xml`, 'inside');
    put(`${roots.outside}/x.xml`, 'outside');
    const fs: ReportFs = {
      ...nodeReportFs,
      opendir: async (path) => {
        const directory = await nodeReportFs.opendir(path);
        if (path === `${roots.checkout}/a`) {
          renameSync(path, `${path}.moved`);
          symlinkSync(roots.outside, path);
        }
        return directory;
      },
    };
    expect(await remove(roots, ['*/x.xml'], {}, fs), 'refused and named').toEqual({ removed: 0, complete: false, reason: 'a directory of a report glob changed while the report files were removed' });
    expect([existsSync(`${roots.outside}/x.xml`), existsSync(`${roots.checkout}/a.moved/x.xml`)], 'neither file is removed').toEqual([true, true]);
  });

  it('removes nothing from a directory that cannot be resolved', async () => {
    const roots = makeRoots('removeresolve');
    put(`${roots.checkout}/a/x.xml`);
    const fs: ReportFs = { ...nodeReportFs, realpath: (path) => (path.endsWith('/a') ? Promise.reject(errno('ENOENT')) : nodeReportFs.realpath(path)) };
    expect(await remove(roots, ['*/x.xml'], {}, fs), 'incomplete').toEqual({ removed: 0, complete: false, reason: 'a directory of a report glob changed while the report files were removed' });
  });

  const UNREACHABLE = 'a directory of a report glob could not be listed, so that report files below it may remain';

  it('is incomplete when a directory that a glob can match cannot be listed, and removes the others', async () => {
    const roots = makeRoots('removeunlisted');
    put(`${roots.checkout}/a/x.xml`);
    put(`${roots.checkout}/b/x.xml`);
    const fs: ReportFs = { ...nodeReportFs, opendir: (path) => (path.endsWith('/a') ? Promise.reject(errno('EACCES')) : nodeReportFs.opendir(path)) };
    expect(await remove(roots, ['*/x.xml'], {}, fs), 'the listing that failed is named').toEqual({ removed: 1, complete: false, reason: UNREACHABLE });
    expect([existsSync(`${roots.checkout}/a/x.xml`), existsSync(`${roots.checkout}/b/x.xml`)], 'the file of the directory that failed is left in place').toEqual([true, false]);
  });

  it.skipIf(process.getuid?.() === 0)('is incomplete when a real directory has no permissions', async () => {
    const roots = makeRoots('removechmod');
    put(`${roots.checkout}/a/x.xml`);
    chmodSync(`${roots.checkout}/a`, 0o000);
    try {
      expect(await remove(roots, ['*/x.xml']), 'a directory that cannot be opened').toEqual({ removed: 0, complete: false, reason: UNREACHABLE });
    } finally {
      chmodSync(`${roots.checkout}/a`, 0o755);
    }
    expect(existsSync(`${roots.checkout}/a/x.xml`), 'the file is left in place').toBe(true);
  });

  it('is incomplete when a directory of the literal part of a glob cannot be examined, and when an error has no code', async () => {
    const roots = makeRoots('removeliteral');
    put(`${roots.checkout}/a/b/x.xml`);
    const denied: ReportFs = { ...nodeReportFs, lstat: (path) => (path.endsWith('/a/b') ? Promise.reject(errno('EACCES')) : nodeReportFs.lstat(path)) };
    expect(await remove(roots, ['a/b/*.xml'], {}, denied), 'the literal directory that failed is named').toEqual({ removed: 0, complete: false, reason: UNREACHABLE });
    const unknown: ReportFs = { ...nodeReportFs, opendir: () => Promise.reject(new Error('boom')) };
    expect(await remove(roots, ['*/x.xml'], {}, unknown), 'an error without a code is a failure').toEqual({ removed: 0, complete: false, reason: UNREACHABLE });
  });

  it('counts a directory that is gone, or a literal part that is a file, as no failure', async () => {
    const roots = makeRoots('removeabsent');
    put(`${roots.checkout}/a/b`);
    put(`${roots.checkout}/c/x.xml`);
    expect(await remove(roots, ['a/b/c/*.xml', 'missing/*.xml']), 'a file where a directory is named, and a directory that does not exist').toEqual({ removed: 0, complete: true, reason: null });
    const gone: ReportFs = { ...nodeReportFs, opendir: () => Promise.reject(errno('ENOENT')) };
    expect(await remove(roots, ['*/x.xml'], {}, gone), 'a directory that vanished after the walk saw it').toEqual({ removed: 0, complete: true, reason: null });
  });

  it('is complete and removes nothing for a missing root or a glob that climbs out', async () => {
    const roots = makeRoots('removenothing');
    put(`${roots.outside}/secret.xml`);
    expect(await remove({ ...roots, checkout: join(roots.outside, 'gone') }, ['*.xml']), 'a missing checkout').toEqual({ removed: 0, complete: true, reason: null });
    expect(await remove(roots, ['../outside/*.xml']), 'a glob with ..').toEqual({ removed: 0, complete: true, reason: null });
    expect(existsSync(`${roots.outside}/secret.xml`), 'the file outside stays').toBe(true);
  });
});
