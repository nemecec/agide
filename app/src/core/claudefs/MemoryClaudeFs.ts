import { basename, dirname, join, normalize, resolve } from 'node:path';
import type { ReadJsonOptions } from './claudeJson';
import type { FsKind } from './fsPort';
import { parseOwnedJson } from './ownedJson';
import type { ClaudeFs } from './types';

interface Entry {
  kind: FsKind;
  uid: number;
  mode: number;
  mtimeMs: number;
  data?: Buffer;
  target?: string;
  children?: Set<string>;
}

export class MemoryClaudeFs implements ClaudeFs {
  private nodes = new Map<string, Entry>();
  constructor(readonly currentUid = 1000) {
    this.put('/', { kind: 'directory', children: new Set() }, 0o700);
  }

  asUser(uid: number): MemoryClaudeFs {
    const view = new MemoryClaudeFs(uid);
    view.nodes = this.nodes;
    return view;
  }

  private put(path: string, value: Pick<Entry, 'kind' | 'data' | 'target' | 'children'>, mode: number): void {
    this.nodes.set(path, { ...value, uid: this.currentUid, mode, mtimeMs: Date.now() });
    if (path !== '/') this.nodes.get(dirname(path))?.children?.add(basename(path));
  }

  symlink(target: string, path: string): void {
    this.put(path, { kind: 'symlink', target }, 0o777);
  }

  setAttributes(path: string, values: Partial<Pick<Entry, 'uid' | 'mode' | 'mtimeMs'>>): void {
    const entry = this.nodes.get(path);
    if (!entry) throw new Error('missing entry');
    Object.assign(entry, values);
  }

  realpath(path: string): string | undefined {
    if (!path) return undefined;
    let parts = path.split('/');
    if (!path.startsWith('/')) parts.unshift(...resolve().split('/'));
    let at = '/';
    let links = 0;
    while (parts.length) {
      const part = parts.shift()!;
      if (!part || part === '.') continue;
      if (part === '..') { at = dirname(at); continue; }
      at = join(at, part);
      const entry = this.nodes.get(at);
      if (!entry) return undefined;
      if (entry.target !== undefined) {
        if (++links > 40) return undefined;
        parts = [...entry.target.split('/'), ...parts];
        at = entry.target.startsWith('/') ? '/' : dirname(at);
      } else if (parts.length && entry.kind !== 'directory') return undefined;
    }
    return at;
  }

  directoryExists(path: string): boolean {
    const real = this.realpath(path);
    return real !== undefined && this.nodes.get(real)?.kind === 'directory';
  }

  lstatFull(path: string) {
    if (normalize(path) !== path) return undefined;
    for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) {
      if (this.nodes.get(dir)?.kind !== 'directory' || dirname(dir) === dir) return undefined;
    }
    const e = this.nodes.get(path);
    if (!e) return undefined;
    return { kind: e.kind, size: e.data?.length ?? 0, mode: e.mode, uid: e.uid, mtimeMs: e.mtimeMs };
  }

  lstat(path: string) {
    const dir = this.realpath(dirname(path));
    return dir === undefined ? undefined : this.lstatFull(join(dir, basename(path)));
  }
  stat(path: string) {
    const real = this.realpath(path);
    return real === undefined ? undefined : this.lstatFull(real);
  }
  *entriesNoFollow(path: string): Iterable<string> {
    if (this.lstatFull(path)?.kind === 'directory') yield* this.nodes.get(path)!.children!;
  }
  readdir(path: string): string[] {
    const real = this.realpath(path);
    return real === undefined ? [] : [...this.entriesNoFollow(real)];
  }
  readFile(path: string): Buffer | undefined {
    const real = this.realpath(path);
    const bytes = real === undefined ? undefined : this.nodes.get(real)?.data;
    return bytes && Buffer.from(bytes);
  }
  ensureDir(path: string): void {
    if (!path.startsWith('/') || normalize(path) !== path) throw new Error('Invalid directory.');
    let dir = '/';
    for (const component of path.split('/').filter(Boolean)) {
      dir = join(dir, component);
      const entry = this.nodes.get(dir);
      if (!entry) this.put(dir, { kind: 'directory', children: new Set() }, 0o700);
      else if (entry.kind !== 'directory') throw new Error('Directory unavailable.');
    }
    if (this.nodes.get(dir)?.uid !== this.currentUid) throw new Error('Directory unavailable.');
    this.setAttributes(dir, { mode: 0o700 });
  }
  writeNew(path: string, data: Buffer, mode: number): boolean {
    if (this.lstat(path)) return false;
    this.writeReplace(path, data, mode);
    return true;
  }
  writeReplace(path: string, data: Buffer, mode: number): void {
    const dir = this.realpath(dirname(path));
    if (!dir || this.nodes.get(dir)?.kind !== 'directory') throw new Error('directory required');
    this.put(join(dir, basename(path)), { kind: 'file', data: Buffer.from(data) }, mode);
  }
  readRange(path: string, offset: number, length: number): Buffer | undefined {
    const stat = this.lstatFull(path);
    if (stat?.kind !== 'file' || stat.uid !== this.currentUid) return undefined;
    return Buffer.from(this.nodes.get(path)!.data!.subarray(offset, offset + length));
  }
  readJsonObjectNoFollow(path: string, cap: number, options?: ReadJsonOptions) { return parseOwnedJson(this, path, cap, options); }

  private copy(from: string, to: string, cap: number, replace: boolean): void {
    const target = this.lstatFull(to);
    if (this.lstatFull(dirname(to))?.kind !== 'directory' || (replace ? target?.kind !== 'file' || target.uid !== this.currentUid : !!target)) throw new Error('copy_failed');
    const data = this.readRange(from, 0, cap + 1);
    if (!data || data.length > cap) throw new Error('copy_failed');
    this.writeReplace(to, data, 0o600);
  }
  async copyExclusive(from: string, to: string, cap: number): Promise<void> { this.copy(from, to, cap, false); }
  async replaceExclusive(from: string, to: string, cap: number): Promise<void> { this.copy(from, to, cap, true); }
}
