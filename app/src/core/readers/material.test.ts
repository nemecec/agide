import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { TaskStartError } from '../tasks/types';
import { createFetchMaterial } from './material';
import type { ReaderSource } from './types';
const reader = { sessionId: 'reader', folderId: 'folder' };
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function rig() {
  const read = vi.fn(async () => ({ number: 1, title: 'Title', body: 'Body', files: ['a.ts', 'b.ts'], state: 'OPEN', headRefName: 'head', baseRefName: 'base', url: '', author: '', isCrossRepository: false }));
  const readerText = vi.fn(async () => ({ ok: true as const, text: 'page', service: 'web' as const, url: 'https://acme.atlassian.net/browse/AB-1' }));
  const deps = { pullRequests: vi.fn(() => ({ read })), readerText, claudeDir: vi.fn((): string | undefined => undefined), forkOf: vi.fn((): string | undefined => undefined), log: vi.fn() };
  return { ...deps, read, fetch: createFetchMaterial(deps) };
}
const sources: ReaderSource[] = [{ kind: 'pull-request', ref: 'acme/repo#1' }, { kind: 'tab', leafId: 'tab' }, { kind: 'session', sessionId: 'session' }];
it('orders PR material and rebuilds the reference', async () => {
  const r = rig();
  expect(await r.fetch(sources[0]!, reader, new AbortController().signal), 'body and paths precede metadata').toEqual({ ok: true, material: { text: 'Body\na.ts\nb.ts\nTitle\nOPEN\nhead\nbase', truncated: false, readRef: 'acme/repo#1' } });
});
it.each(['https://acme.atlassian.net/browse/AB-1', 'https://a.b.atlassian.net/browse/AB-1', 'https://github.com/acme/repo/issues/1', 'https://github.com/acme/repo/pull/1'])('keeps only launchable page references: %s', async url => {
  const r = rig(); r.readerText.mockResolvedValue({ ok: true, text: 'page', service: 'web', url });
  const result = await r.fetch(sources[1]!, reader, new AbortController().signal);
  expect(result.ok, 'page can be read').toBe(true);
  if (!result.ok) return;
  expect(result.material.readRef, 'reference fits a task source').toBe(url.includes('a.b.') || url.includes('/issues/') ? undefined : url.includes('atlassian') ? 'AB-1' : 'acme/repo#1');
  expect(result.material.page?.site, 'only a launchable Jira site is kept').toBe(url.includes('acme.atlassian') ? 'acme.atlassian.net' : undefined);
});
it.each(sources)('fetches nothing after abort: $kind', async source => {
  const r = rig(); const c = new AbortController(); c.abort();
  expect(await r.fetch(source, reader, c.signal), 'pre-aborted source').toEqual({ ok: false, code: 'cancelled' });
  expect(r.pullRequests.mock.calls.length + r.readerText.mock.calls.length + r.claudeDir.mock.calls.length, 'no source touched').toBe(0);
});
it('releases a tab that never answers', async () => {
  const r = rig(); r.readerText.mockReturnValue(new Promise(() => {})); const c = new AbortController();
  const work = r.fetch(sources[1]!, reader, c.signal); c.abort();
  expect(await work, 'hanging page releases fetch').toEqual({ ok: false, code: 'cancelled' });
});
it.each([true, false])('waits for gh to end and cancellation wins its answer: %s', async fails => {
  const r = rig(); let end!: () => void; const c = new AbortController();
  r.read.mockImplementation(async () => { await new Promise<void>(resolve => { end = resolve; }); if (fails) throw new TaskStartError('gh_not_signed_in', 'private error'); return { number: 1, title: '', body: 'text', files: [], state: '', headRefName: '', baseRefName: '', url: '', author: '', isCrossRepository: false }; });
  let settled = false; const work = r.fetch(sources[0]!, reader, c.signal).then(result => { settled = true; return result; });
  c.abort(); await Promise.resolve();
  expect(settled, 'gh fetch waits for process ending').toBe(false); end();
  expect(await work, 'abort wins success and failure').toEqual({ ok: false, code: 'cancelled' });
});
it('keeps error messages only in the log', async () => {
  const r = rig(); r.read.mockRejectedValue(new TaskStartError('gh_not_signed_in', 'private error'));
  expect(await r.fetch(sources[0]!, reader, new AbortController().signal), 'fixed error code').toEqual({ ok: false, code: 'gh_not_signed_in' });
  expect(r.log, 'error goes to app log').toHaveBeenCalledWith('private error');
});
it('reads the fork transcript under projects and reports clipping', async () => {
  const r = rig(); const root = mkdtempSync(join(tmpdir(), 'reader-material-')); roots.push(root);
  mkdirSync(join(root, 'projects', 'work'), { recursive: true });
  writeFileSync(join(root, 'projects', 'work', 'fork.jsonl'), JSON.stringify({ type: 'user', message: { content: 'a'.repeat(5000) } }));
  r.claudeDir.mockReturnValue(root); r.forkOf.mockReturnValue('fork');
  expect(await r.fetch(sources[2]!, reader, new AbortController().signal), 'fork is read with truncation').toMatchObject({ ok: true, material: { truncated: true } });
});

it('refuses a transcript path outside projects even if location returns it', async () => {
  const location = await import('../summary/transcriptLocation');
  const r = rig(); const root = mkdtempSync(join(tmpdir(), 'reader-boundary-')); roots.push(root);
  mkdirSync(join(root, 'projects')); const outside = join(root, 'outside.jsonl');
  writeFileSync(outside, JSON.stringify({ type: 'user', message: { content: 'outside' } }));
  r.claudeDir.mockReturnValue(root);
  const spy = vi.spyOn(location, 'locateTranscript').mockReturnValue(outside);
  try { expect(await r.fetch(sources[2]!, reader, new AbortController().signal), 'projects is the read boundary').toEqual({ ok: false, code: 'source_unreadable' }); }
  finally { spy.mockRestore(); }
});
it('cancellation wins a session lookup and a late page failure', async () => {
  const r = rig(); const c = new AbortController();
  r.claudeDir.mockImplementation(() => { c.abort(); return undefined; });
  expect(await r.fetch(sources[2]!, reader, c.signal), 'session cancellation wins no material').toEqual({ ok: false, code: 'cancelled' });
  const p = new AbortController(); r.readerText.mockImplementation(async () => { p.abort(); throw new Error('page failure'); });
  expect(await r.fetch(sources[1]!, reader, p.signal), 'page cancellation wins failure').toEqual({ ok: false, code: 'cancelled' });
});

it('cancellation wins successful answers from every source', async () => {
  for (const source of sources) {
    const r = rig(); const controller = new AbortController();
    if (source.kind === 'tab') r.readerText.mockImplementation(async () => { controller.abort(); return { ok: true, text: 'page', service: 'web', url: 'https://example.com' }; });
    if (source.kind === 'pull-request') {
      const answer = await r.read(); r.read.mockImplementation(async () => { controller.abort(); return answer; });
    }
    let restore = () => {};
    if (source.kind === 'session') {
      const input = await import('../summary/transcriptInput');
      const root = mkdtempSync(join(tmpdir(), 'reader-success-')); roots.push(root);
      mkdirSync(join(root, 'projects', 'work'), { recursive: true });
      writeFileSync(join(root, 'projects', 'work', 'session.jsonl'), '{}'); r.claudeDir.mockReturnValue(root);
      const spy = vi.spyOn(input, 'readSummaryInput').mockImplementation(() => { controller.abort(); return { text: 'session', cut: false, transcriptBytes: 2 }; }); restore = () => spy.mockRestore();
    }
    try { expect(await r.fetch(source, reader, controller.signal), `cancelled ${source.kind} discards its material`).toEqual({ ok: false, code: 'cancelled' }); } finally { restore(); }
  }
});
it('returns no material for empty page text and a missing session', async () => {
  const r = rig(); r.readerText.mockResolvedValue({ ok: true, text: ' \n ', service: 'web', url: 'https://example.com' });
  for (const source of sources.slice(1)) expect(await r.fetch(source, reader, new AbortController().signal), `empty ${source.kind} has no material`).toEqual({ ok: false, code: 'no_material' });
});


it('selects the transcript directory for the requested session', async () => {
  const r = rig();
  await r.fetch({ kind: 'session', sessionId: 'source' }, reader, new AbortController().signal);
  expect(r.claudeDir).toHaveBeenCalledWith('source');
});
