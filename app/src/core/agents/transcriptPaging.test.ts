import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { readTranscript } from './transcriptFiles';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function file(text: string, compressed: boolean) { const root = mkdtempSync(join(tmpdir(), 'transcript-page-')); roots.push(root); const path = join(root, 'transcript'); writeFileSync(path, compressed ? gzipSync(text) : text); return path; }
it.each([false, true])('bounds retained entries and reaches earlier text, compressed=%s', async (compressed) => {
  const path = file(Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n'), compressed);
  const first = await readTranscript(path, compressed);
  expect(first.entries).toHaveLength(100);
  expect(first.entries.at(-1)?.text).toBe('line 249');
  expect(first.truncated).toBe(true);
  const previous = first.previous;
  expect(previous).toBeDefined();
  const second = await readTranscript(path, compressed, undefined, previous);
  expect(second.entries.at(-1)?.text).toBe('line 149');
  expect(second.entries).toHaveLength(100);
});
it('bounds blocks within a line and exposes the preceding blocks', async () => {
  const path = file(JSON.stringify({ type: 'assistant', message: { content: Array.from({ length: 230 }, (_, i) => ({ type: 'text', text: `block ${i}` })) } }), false);
  const first = await readTranscript(path);
  expect(first.entries).toHaveLength(100);
  expect(first.entries[0]?.text).toBe('block 130');
  const second = await readTranscript(path, false, undefined, first.previous);
  expect(second.entries.at(-1)?.text).toBe('block 129');
});
it.each([false, true])('keeps pages complete across byte boundaries, compressed=%s', async (compressed) => {
  const lines = Array.from({ length: 60 }, (_, i) => JSON.stringify({ type: 'user', message: { content: `entry ${i} é` } }));
  const path = file(lines.join('\n'), compressed);
  const seen: string[] = [];
  let before: import('./view').TranscriptCursor | undefined;
  do {
    const page = await readTranscript(path, compressed, 301, before);
    expect(page.entries.length).toBeLessThan(10);
    seen.unshift(...page.entries.map(entry => entry.text));
    before = page.previous;
  } while (before !== undefined);
  expect(seen).toEqual(Array.from({ length: 60 }, (_, i) => `entry ${i} é`));
});
it('bounds retained text when entries are long', async () => {
  const path = file(Array.from({ length: 150 }, () => 'x'.repeat(5000)).join('\n'), false);
  const page = await readTranscript(path);
  expect(page.entries.reduce((sum, entry) => sum + entry.text.length, 0)).toBeLessThanOrEqual(200100);
});
