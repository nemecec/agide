import { createHash } from 'node:crypto';
import { isInside } from './refusedRoots';
import { isHiddenName, joinMountPath, mountPathSegments } from './pathRules';
import type { FileStamp, GuardOptions, MountEntry, MountFs, MountPath, MountRoot, Refusal, RootIdentity } from './types';

type Node =
  | { readonly type: 'dir'; readonly inode: number }
  | { readonly type: 'file'; text: string; mtimeMs: number; links: number; readonly inode: number }
  | { readonly type: 'link'; readonly target: string; readonly inode: number }
  | { readonly type: 'fifo'; readonly inode: number };

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const parentOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0)) || '/';
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/**
 * A file system in memory that applies the rules of the path guard of 0044 section 4.9 (the model of `PathGuard`): real
 * paths, containment, hidden names on the requested path and on the real path, file types, hard links for agents, size and
 * text checks. The contract suite of the mount service runs on it. It also has the methods a test uses to build a layout.
 * Absolute paths use `/` and have no `..`.
 */
export class InMemoryMountFs implements MountFs {
  private readonly nodes = new Map<string, Node>();
  private nextInode = 100;
  private clock = 1000;
  private rootCount = 0;

  constructor() {
    this.nodes.set('/', { type: 'dir', inode: this.nextInode++ });
  }

  // Layout

  /** A fresh directory for a test; everything it creates goes below it. */
  root(name: string): string {
    this.rootCount += 1;
    const path = `/vault-${String(this.rootCount)}-${name}`;
    this.dir(path);
    return path;
  }

  dir(path: string): void {
    this.ensureParents(path);
    this.nodes.set(path, { type: 'dir', inode: this.nextInode++ });
  }

  file(path: string, text: string): void {
    this.ensureParents(path);
    this.clock += 1;
    this.nodes.set(path, { type: 'file', text, mtimeMs: this.clock, links: 1, inode: this.nextInode++ });
  }

  link(path: string, target: string): void {
    this.ensureParents(path);
    this.nodes.set(path, { type: 'link', target, inode: this.nextInode++ });
  }

  /** A second name for an existing file: both names share one file. */
  hardLink(path: string, existing: string): void {
    const node = this.nodes.get(existing);
    if (node?.type !== 'file') throw new Error(`${existing} is no file`);
    this.ensureParents(path);
    node.links += 1;
    this.nodes.set(path, node);
  }

  fifo(path: string): void {
    this.ensureParents(path);
    this.nodes.set(path, { type: 'fifo', inode: this.nextInode++ });
  }

  /** Removes the path and everything below it. */
  remove(path: string): void {
    for (const key of [...this.nodes.keys()]) if (isInside(key, path)) this.release(key);
  }

  /** Moves the path and everything below it. */
  rename(from: string, to: string): void {
    this.ensureParents(to);
    for (const [key, node] of [...this.nodes.entries()]) {
      if (!isInside(key, from)) continue;
      this.nodes.delete(key);
      this.nodes.set(`${to}${key.slice(from.length)}`, node);
    }
  }

  /** Another program changes the text of an existing file. */
  write(path: string, text: string): void {
    const node = this.nodes.get(path);
    if (node?.type !== 'file') throw new Error(`${path} is no file`);
    this.clock += 1;
    node.text = text;
    node.mtimeMs = this.clock;
  }

  read(path: string): string | undefined {
    const node = this.nodes.get(path);
    return node?.type === 'file' ? node.text : undefined;
  }

  exists(path: string): boolean {
    return this.nodes.has(path);
  }

  private ensureParents(path: string): void {
    const parent = parentOf(path);
    if (this.nodes.has(parent)) return;
    this.ensureParents(parent);
    this.nodes.set(parent, { type: 'dir', inode: this.nextInode++ });
  }

  private release(path: string): void {
    const node = this.nodes.get(path);
    if (node?.type === 'file') node.links -= 1;
    this.nodes.delete(path);
  }

  // Resolution

  /** The real path of an absolute path: links followed in every component; `undefined` when something is missing. */
  private realpath(path: string, hops = 0): string | undefined {
    if (hops > 40) return undefined;
    let current = '';
    const parts = path.split('/').filter((part) => part !== '');
    for (const [index, part] of parts.entries()) {
      current = `${current}/${part}`;
      const node = this.nodes.get(current);
      if (!node) return undefined;
      if (node.type === 'link') {
        const target = node.target.startsWith('/') ? node.target : `${parentOf(current)}/${node.target}`;
        const resolved = this.realpath(target, hops + 1);
        if (resolved === undefined) return undefined;
        current = resolved === '/' ? '' : resolved;
      } else if (index < parts.length - 1 && node.type !== 'dir') return undefined;
    }
    return current === '' ? '/' : current;
  }

  identity(path: string): Promise<RootIdentity | undefined> {
    const real = this.realpath(path);
    const node = real === undefined ? undefined : this.nodes.get(real);
    if (real === undefined || (node?.type !== 'dir' && node?.type !== 'file')) return Promise.resolve(undefined);
    return Promise.resolve({ realPath: real, device: 1, inode: node.inode, kind: node.type === 'dir' ? 'directory' : 'file' });
  }

  resolve(root: MountRoot, path: MountPath, options: GuardOptions = {}): ReturnType<MountFs['resolve']> {
    const parsed = mountPathSegments(path);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (!root.showHidden && parsed.segments.some(isHiddenName)) return { ok: false, reason: 'hidden' };
    const joined = parsed.segments.length === 0 ? root.realPath : `${root.realPath}/${parsed.segments.join('/')}`;
    const real = this.realpath(joined);
    if (real === undefined) return { ok: false, reason: 'missing' };
    if (!isInside(real, root.realPath)) return { ok: false, reason: 'leaves_mount' };
    const below = real.slice(root.realPath.length).split('/').filter((part) => part !== '');
    if (!root.showHidden && below.some(isHiddenName)) return { ok: false, reason: 'hidden' };
    const node = this.nodes.get(real);
    if (node?.type === 'dir') return { ok: true, real, kind: 'directory' };
    if (node?.type !== 'file') return { ok: false, reason: 'not_regular' };
    if (options.agent === true && node.links > 1) return { ok: false, reason: 'hard_link' };
    return { ok: true, real, kind: 'file' };
  }

  readText(root: MountRoot, path: MountPath, maxBytes: number, options: GuardOptions = {}): ReturnType<MountFs['readText']> {
    const resolved = this.resolve(root, path, options);
    if (!resolved.ok) return Promise.resolve(resolved);
    const node = this.nodes.get(resolved.real);
    if (resolved.kind !== 'file' || node?.type !== 'file') return Promise.resolve({ ok: false, reason: 'not_regular' });
    const size = Buffer.byteLength(node.text);
    if (size > maxBytes) return Promise.resolve({ ok: false, reason: 'too_large' });
    if (node.text.includes('\u0000')) return Promise.resolve({ ok: false, reason: 'binary' });
    return Promise.resolve({ ok: true, text: node.text, sha256: sha256(node.text), size, mtimeMs: node.mtimeMs });
  }

  writeText(root: MountRoot, path: MountPath, text: string, expectedSha256: string | null, maxBytes: number, confirm?: () => void): ReturnType<MountFs['writeText']> {
    const refuse = (reason: Refusal | 'conflict') => Promise.resolve({ ok: false as const, reason });
    if (text.includes('\u0000')) return refuse('binary');
    if (Buffer.byteLength(text) > maxBytes) return refuse('too_large');
    const parsed = mountPathSegments(path);
    if (!parsed.ok) return refuse(parsed.reason);
    if (parsed.segments.length === 0 && expectedSha256 === null) return refuse('conflict');
    const existing = this.resolve(root, path);
    let target: string;
    if (existing.ok) {
      const node = this.nodes.get(existing.real);
      if (existing.kind !== 'file' || node?.type !== 'file') return refuse('not_regular');
      if (expectedSha256 === null || sha256(node.text) !== expectedSha256) return refuse('conflict');
      target = existing.real;
    } else if (existing.reason === 'missing' && expectedSha256 === null && parsed.segments.length > 0) {
      const name = parsed.segments.at(-1) as string;
      const parent = this.resolve(root, parsed.segments.slice(0, -1).join('/'));
      if (!parent.ok) return refuse(parent.reason);
      if (parent.kind !== 'directory') return refuse('not_regular');
      target = joinMountPath(parent.real, name);
      if (this.nodes.has(target)) return refuse('missing');
    } else return refuse(existing.reason);
    confirm?.();
    const previous = this.nodes.get(target);
    if (previous?.type === 'file') previous.links -= 1;
    this.clock += 1;
    this.nodes.set(target, { type: 'file', text, mtimeMs: this.clock, links: 1, inode: this.nextInode++ });
    return Promise.resolve({ ok: true, sha256: sha256(text) });
  }

  list(root: MountRoot, path: MountPath): ReturnType<MountFs['list']> {
    const resolved = this.resolve(root, path);
    if (!resolved.ok) return Promise.resolve(resolved);
    if (resolved.kind !== 'directory') return Promise.resolve({ ok: false, reason: 'not_regular' });
    const entries: MountEntry[] = [];
    for (const [key, node] of this.nodes) {
      if (key === resolved.real || parentOf(key) !== resolved.real) continue;
      const name = nameOf(key);
      entries.push(this.entry(root, name, joinMountPath(this.directoryPath(path), name), key, node));
    }
    return Promise.resolve({ ok: true, entries });
  }

  private directoryPath(path: MountPath): MountPath {
    const parsed = mountPathSegments(path);
    return parsed.ok ? parsed.segments.join('/') : path;
  }

  private entry(root: MountRoot, name: string, path: MountPath, key: string, node: Node): MountEntry {
    if (node.type === 'dir') return { name, path, type: 'directory', hidden: isHiddenName(name) };
    if (node.type === 'fifo') return { name, path, type: 'other', hidden: isHiddenName(name) };
    if (node.type === 'file') {
      const lower = name.toLowerCase();
      const opensAs = lower.endsWith('.md') || lower.endsWith('.markdown') ? 'markdown' : lower.endsWith('.txt') ? 'text' : 'other';
      return { name, path, type: 'file', size: Buffer.byteLength(node.text), mtimeMs: node.mtimeMs, hidden: isHiddenName(name), opensAs };
    }
    const real = this.realpath(key);
    if (real === undefined) return { name, path, type: 'link', hidden: isHiddenName(name), link: 'dangling' };
    if (!isInside(real, root.realPath)) return { name, path, type: 'link', hidden: isHiddenName(name), link: 'outside' };
    const below = real.slice(root.realPath.length).split('/').filter((part) => part !== '');
    return { name, path, type: 'link', hidden: isHiddenName(name) || below.some(isHiddenName), link: 'inside' };
  }
}
