import { constants } from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

export const WALK_LIMIT_MS = 60_000;

interface WalkOptions {
  readonly unchangedSince?: string;
  readonly limitMs?: number;
  readonly clock?: () => number;
  readonly device?: (path: string, actual: number) => number;
}

/** Walks the whole worktree without following links and checks timestamps only in ignored entries. */
export async function walkWorktree(root: string, ignored: readonly string[], options: WalkOptions = {}): Promise<void> {
  const clock = options.clock ?? (() => performance.now());
  const end = clock() + (options.limitMs ?? WALK_LIMIT_MS);
  const since = options.unchangedSince === undefined ? Infinity : Date.parse(options.unchangedSince);
  if (Number.isNaN(since)) throw new Error('the time of the listing is no date');
  const checkTime = (): void => {
    if (clock() > end) throw new Error('the worktree takes too long to read');
  };
  const device = options.device ?? ((_path: string, actual: number) => actual);
  checkTime();
  const rootStat = await lstat(root);
  const rootDevice = device(root, rootStat.dev);
  checkTime();
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('the worktree is not a directory');
  const ignoredPaths = new Set(ignored.map((entry) => resolve(root, entry).normalize('NFC')));
  const unseen = new Set(ignoredPaths);
  const open = [{ path: root, isIgnored: false }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    checkTime();
    const { path } = next;
    const normalized = path.normalize('NFC');
    const isIgnored = next.isIgnored || ignoredPaths.has(normalized);
    unseen.delete(normalized);
    const entry = await lstat(path);
    checkTime();
    if (device(path, entry.dev) !== rootDevice) throw new Error('an entry is on another device');
    if (path === join(root, '.git') && entry.isFile()) continue;
    if (basename(path).toLowerCase() === '.git') throw new Error('the worktree holds a repository');
    if (isIgnored && entry.ctimeMs >= since) throw new Error('an ignored file changed after the card');
    if (!entry.isDirectory()) continue;
    if ((entry.mode & 0o222) === 0 || (entry.mode & 0o111) === 0) throw new Error('a folder is not writable or searchable');
    await access(path, constants.W_OK | constants.X_OK);
    checkTime();
    const names = await readdir(path);
    checkTime();
    if (names.includes('HEAD') && names.includes('objects')) throw new Error('the worktree holds a bare repository');
    for (const name of names) open.push({ path: join(path, name), isIgnored });
  }
  if (unseen.size > 0) throw new Error('an ignored entry is absent from the walk');
}
