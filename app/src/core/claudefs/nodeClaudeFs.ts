import { randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fchmodSync, fstatSync, lstatSync, opendirSync, openSync, readSync, type Stats } from 'node:fs';
import { link, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, normalize } from 'node:path';
import type { ClaudeFs } from './types';
import { nodeCopyFs } from './fsPort';
import { openDirectory } from './directories';
import { parseOwnedJson } from './ownedJson';

const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

function inParent<T>(path: string, work: (name: string) => T): T {
  if (normalize(path) !== path) throw new Error('Invalid path.');
  const parent = openDirectory(dirname(path));
  try {
    return work(join(parent.path, basename(path)));
  } finally {
    closeSync(parent.fd);
  }
}

function inspect(path: string): Stats | undefined {
  try {
    // At the root the Linux descriptor path is itself a link.
    if (path === '/') return lstatSync('/');
    return inParent(path, name => lstatSync(name, { throwIfNoEntry: false }));
  } catch {
    return undefined;
  }
}

function owned(stat: Stats | undefined, uid: number): boolean {
  return !!stat && stat.isFile() && stat.uid === uid;
}

function ownedFile(path: string, uid: number): boolean {
  return owned(lstatSync(path, { throwIfNoEntry: false }), uid);
}

async function streamCopy(from: string, dir: string, name: string, cap: number, uid: number, replace: boolean): Promise<void> {
  const source = await open(from, flags);
  try {
    const stat = await source.stat();
    if (!owned(stat, uid) || stat.size > cap) throw new Error('copy_failed');
    const temp = join(dir, '.import-' + randomUUID());
    const out = await open(temp, 'wx', 0o600);
    let renamed = false;
    try {
      const chunk = Buffer.alloc(64 * 1024);
      let total = 0;
      while (true) {
        const { bytesRead } = await source.read(chunk, 0, Math.min(cap - total + 1, chunk.length), null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > cap) throw new Error('copy_failed');
        await out.writeFile(chunk.subarray(0, bytesRead));
      }
      const to = join(dir, name);
      if (replace) {
        if (!ownedFile(to, uid)) throw new Error('copy_failed');
        await rename(temp, to);
        renamed = true;
      } else {
        await link(temp, to);
      }
    } finally {
      try { await out.close(); } finally { if (!renamed) await unlink(temp); }
    }
  } finally {
    await source.close();
  }
}

async function copy(from: string, to: string, cap: number, uid: number, replace: boolean): Promise<void> {
  try {
    if (normalize(from) !== from || normalize(to) !== to) throw new Error();
    const source = openDirectory(dirname(from));
    try {
      const path = join(source.path, basename(from));
      if (!ownedFile(path, uid)) throw new Error();
      const target = openDirectory(dirname(to));
      try {
        await streamCopy(path, target.path, basename(to), cap, uid, replace);
      } finally {
        closeSync(target.fd);
      }
    } finally {
      closeSync(source.fd);
    }
  } catch {
    throw new Error('copy_failed');
  }
}

export function createNodeClaudeFs(uid: () => number): ClaudeFs {
  return {
    ...nodeCopyFs,
    ensureDir(path) {
      const dir = openDirectory(path, true);
      try {
        if (fstatSync(dir.fd).uid !== uid()) throw new Error('Directory unavailable.');
        fchmodSync(dir.fd, 0o700);
      } finally {
        closeSync(dir.fd);
      }
    },
    writeReplace(path, data, mode) {
      try { inParent(path, name => nodeCopyFs.writeReplace(name, data, mode)); }
      catch { throw new Error('Write failed.'); }
    },
    get currentUid() { return uid(); },
    directoryExists(path) {
      // The trailing slash requires the entry to be a directory.
      return existsSync(path + '/');
    },
    lstatFull(path) {
      const s = inspect(path);
      if (!s) return undefined;
      const kind = s.isDirectory() ? 'directory' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : 'other';
      return { kind, size: s.size, uid: s.uid, mode: s.mode, mtimeMs: s.mtimeMs };
    },
    *entriesNoFollow(path) {
      try {
        const parent = openDirectory(path);
        try {
          const dir = opendirSync(parent.path, { bufferSize: 1 });
          try {
            for (let entry = dir.readSync(); entry; entry = dir.readSync()) yield entry.name;
          } finally {
            dir.closeSync();
          }
        } finally {
          closeSync(parent.fd);
        }
      } catch {
        return;
      }
    },
    readRange(path, offset, length) {
      try {
        const fd = inParent(path, name => ownedFile(name, uid()) ? openSync(name, flags) : undefined);
        if (fd === undefined) return undefined;
        try {
          const stat = fstatSync(fd);
          if (!owned(stat, uid())) return undefined;
          const data = Buffer.alloc(Math.min(length, Math.max(0, stat.size - offset)));
          let filled = 0;
          while (filled < data.length) {
            const n = readSync(fd, data, filled, data.length - filled, offset + filled);
            if (!n) break;
            filled += n;
          }
          return data.subarray(0, filled);
        } finally {
          closeSync(fd);
        }
      } catch {
        return undefined;
      }
    },
    readJsonObjectNoFollow(path, maxBytes, options) { return parseOwnedJson(this, path, maxBytes, options); },
    copyExclusive: (from, to, cap) => copy(from, to, cap, uid(), false),
    replaceExclusive: (from, to, cap) => copy(from, to, cap, uid(), true),
  };
}

export const nodeClaudeFs = createNodeClaudeFs(() => process.getuid?.() ?? -1);
