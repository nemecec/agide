import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Address children through the open directory. A rename during an asynchronous copy cannot redirect a later write or cleanup.
function directoryPath(fd: number): string {
  if (process.platform === 'linux') return '/proc/self/fd/' + fd;
  if (process.platform === 'darwin') {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    return '/.vol/' + dev + '/' + ino;
  }
  throw new Error('Unsupported directory access.');
}

export function openDirectory(path: string, create = false): { fd: number; path: string } {
  if (!isAbsolute(path) || normalize(path) !== path) throw new Error('Invalid directory.');
  let fd = openSync('/', directoryFlags);
  try {
    for (const component of path.split('/').filter(Boolean)) {
      const child = join(directoryPath(fd), component);
      let next;
      try {
        next = openSync(child, directoryFlags);
      } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try { mkdirSync(child, 0o700); } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        next = openSync(child, directoryFlags);
      }
      closeSync(fd);
      fd = next;
    }
    return { fd, path: directoryPath(fd) };
  } catch {
    closeSync(fd);
    throw new Error('Directory unavailable.');
  }
}
