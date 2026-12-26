import { closeSync, constants, fstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, relative } from 'node:path';

const LISTED = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK;
// The way to a directory needs the right to enter and not the right to list: `O_SEARCH` of macOS, `O_PATH` of Linux.
const ENTERED = constants.O_DIRECTORY | constants.O_NONBLOCK | (process.platform === 'darwin' ? 0x40000000 : 0x200000);

export interface HeldDirectory {
  readonly fd: number;
  /** Leads to the open directory also after a rename. On a volume without such paths it is the name, compared with the open directory at every use. */
  readonly path: string;
}

function hold(fd: number, name: string): HeldDirectory {
  const { dev, ino } = fstatSync(fd, { bigint: true });
  const leads = (path: string): boolean => {
    try {
      const found = statSync(path, { bigint: true });
      return found.dev === dev && found.ino === ino;
    } catch { return false; }
  };
  const direct = process.platform === 'linux' ? '/proc/self/fd/' + fd : '/.vol/' + dev + '/' + ino;
  if (leads(direct)) return { fd, path: direct };
  return {
    fd,
    get path() {
      if (!leads(name)) throw new Error('Directory unavailable.');
      return name;
    },
  };
}

/** Opens an entry through its directory and looks at the directory again: a name that leads elsewhere after the open counts for nothing. */
export function openIn(directory: { readonly path: string }, name: string, flags: number, mode?: number): number {
  const path = directory.path;
  const fd = openSync(join(path, name), flags, mode);
  try {
    if (directory.path !== path) throw new Error('Directory unavailable.');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Opens the directory `name` of a held directory, never through a link. The caller closes both. */
export function openChild(directory: HeldDirectory, name: string, create = false, listed = true): HeldDirectory {
  const flags = (listed ? LISTED : ENTERED) | constants.O_NOFOLLOW;
  // The path can throw, so it is read before there is a descriptor to close.
  const path = join(directory.path, name);
  let fd;
  try {
    fd = openIn(directory, name, flags);
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try { mkdirSync(path, 0o700); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    fd = openIn(directory, name, flags);
  }
  return hold(fd, path);
}

/**
 * Opens a directory below `root`, the place that the app or the user chose. Links on the way to `root` are followed
 * once, at its open; every directory below it is opened through its parent and is never a link. Without a `root` no
 * link is followed at all. A caller that opens an entry by name does not need the right to list: `listed` is false.
 */
export function openDirectory(path: string, create = false, root = '/', listed = true): HeldDirectory {
  const below = relative(root, path).split('/').filter(Boolean);
  if (!isAbsolute(path) || normalize(path) !== path || !isAbsolute(root) || below[0] === '..') throw new Error('Invalid directory.');
  let directory: HeldDirectory | undefined;
  try {
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    directory = hold(openSync(root, listed && !below.length ? LISTED : ENTERED), root);
    for (const [index, name] of below.entries()) {
      const child = openChild(directory, name, create, listed && index === below.length - 1);
      closeSync(directory.fd);
      directory = child;
    }
    return directory;
  } catch {
    if (directory) closeSync(directory.fd);
    throw new Error('Directory unavailable.');
  }
}
