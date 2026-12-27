import type { ReadJsonOptions } from './claudeJson';
import type { ClaudeFs } from './types';

export function parseOwnedJson(fs: ClaudeFs, path: string, maxBytes: number, options: ReadJsonOptions = {}): ReturnType<ClaudeFs['readJsonObjectNoFollow']> {
  const stat = fs.lstatFull(path);
  if (!stat) return { kind: 'missing' };
  if (stat.kind === 'symlink') return { kind: 'link' };
  if (stat.kind !== 'file' || stat.uid !== fs.currentUid || stat.size > maxBytes) return { kind: 'unreadable' };
  const bytes = fs.readRange(path, 0, maxBytes + 1);
  if (!bytes || bytes.length > maxBytes) return { kind: 'unreadable' };
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: options.replaceMalformed !== true }).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return { kind: 'ok', value: value as Record<string, unknown> };
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'unreadable' };
}
