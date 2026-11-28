import { createHash } from 'node:crypto';
import type { NoteFiles, NoteFileStamp } from './types';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The file side of notes in memory: absolute paths, a stamp with a counter as the modification time. `refused` lists
 * directories that are refused with everything inside them, as the protected places of section 4.9 are.
 */
export class InMemoryNoteFiles implements NoteFiles {
  private readonly files = new Map<string, { text: string; mtimeMs: number }>();
  private clock = 1;

  constructor(private readonly refused: readonly string[] = []) {}

  private isRefused(path: string): boolean {
    return !path.startsWith('/') || path.includes('/../') || path.endsWith('/') || this.refused.some((dir) => path === dir || path.startsWith(`${dir}/`));
  }

  private stampOf(text: string, mtimeMs: number): NoteFileStamp {
    return { sha256: sha256(text), size: Buffer.byteLength(text), mtimeMs };
  }

  write(path: string, text: string, options: { overwrite: boolean; expected?: NoteFileStamp }): ReturnType<NoteFiles['write']> {
    if (this.isRefused(path)) return Promise.resolve({ ok: false, reason: 'refused' });
    const existing = this.files.get(path);
    if (existing && !options.overwrite) return Promise.resolve({ ok: false, reason: 'exists' });
    if (options.expected !== undefined) {
      if (!existing) return Promise.resolve({ ok: false, reason: 'missing' });
      const current = this.stampOf(existing.text, existing.mtimeMs);
      if (current.sha256 !== options.expected.sha256 || current.size !== options.expected.size || current.mtimeMs !== options.expected.mtimeMs) return Promise.resolve({ ok: false, reason: 'conflict' });
    }
    this.clock += 1;
    this.files.set(path, { text, mtimeMs: this.clock });
    return Promise.resolve({ ok: true, realPath: path, stamp: this.stampOf(text, this.clock) });
  }

  read(path: string): ReturnType<NoteFiles['read']> {
    if (this.isRefused(path)) return Promise.resolve({ ok: false, reason: 'refused' });
    const file = this.files.get(path);
    if (!file) return Promise.resolve({ ok: false, reason: 'missing' });
    return Promise.resolve({ ok: true, text: file.text, stamp: this.stampOf(file.text, file.mtimeMs), realPath: path });
  }

  /** Another program writes the file. */
  external(path: string, text: string): void {
    this.clock += 1;
    this.files.set(path, { text, mtimeMs: this.clock });
  }

  remove(path: string): void {
    this.files.delete(path);
  }

  text(path: string): string | undefined {
    return this.files.get(path)?.text;
  }
}
