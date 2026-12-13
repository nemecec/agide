import { execFileSync } from 'node:child_process';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemorySessionRefsStore } from '../sessionrefs/MemorySessionRefsStore';
import { scanTranscriptForRefs } from '../sessionrefs/scanTranscriptForRefs';
import { inspectTranscript } from '../sessionrefs/tailerFiles';
import { SessionWatcher } from './SessionWatcher';
import { readAppendedFrom } from './readAppended';

const race = vi.hoisted(() => ({ beforeRead: undefined as (() => void) | undefined, beforeOpen: undefined as ((name: string) => string) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readSync: (...args: Parameters<typeof fs.readSync>) => {
    race.beforeRead?.();
    return fs.readSync(...args);
  }, openSync: (path: string, flags: number) => fs.openSync(race.beforeOpen?.(path) ?? path, flags) };
});
let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'ref-reader-'));
  path = join(dir, 'input');
});
afterEach(() => { race.beforeRead = undefined; race.beforeOpen = undefined; rmSync(dir, { recursive: true, force: true }); });

it('returns complete UTF-8 lines and byte offsets within one read budget', () => {
  writeFileSync(path, 'é\nnext');
  expect(readAppendedFrom(path, 0, 5)).toMatchObject({ status: 'ok', lines: ['é'], offset: 3, readEnd: 5 });
  expect(readAppendedFrom(path, 3, 10)).toMatchObject({ status: 'ok', lines: [], offset: 3 });
  appendFileSync(path, '\nlast\n');
  expect(readAppendedFrom(path, 3, 5)).toMatchObject({ lines: ['next'], offset: 8 });
  expect(readAppendedFrom(path, 99, 5).status).toBe('truncated');
});

it('reports a missing file, a directory and a symbolic link', () => {
  expect(readAppendedFrom(path, 0, 20).status).toBe('missing');
  expect(readAppendedFrom(dir, 0, 20).status).toBe('not_regular');
  symlinkSync(dir, path);
  expect(readAppendedFrom(path, 0, 20).status).toBe('linked');
});

it('refuses a link substituted between inspection and open', () => {
  writeFileSync(path, 'data\n');
  race.beforeOpen = name => {
    if (name.endsWith('/input')) {
      renameSync(path, path + '-target');
      symlinkSync(path + '-target', path);
    }
    return name;
  };
  expect(readAppendedFrom(path, 0, 20).status).toBe('unreadable');
});

it('refuses a second name added at open before reading bytes or indexing labels', async () => {
  writeFileSync(path, JSON.stringify({ type: 'user', message: { content: 'APP-10' } }) + '\n');
  expect(inspectTranscript(path, dir)).toHaveProperty('stamp');
  const read = vi.fn();
  race.beforeRead = read;
  race.beforeOpen = name => {
    if (name.endsWith('/input')) linkSync(path, path + '-copy');
    return name;
  };
  const store = new MemorySessionRefsStore();
  const result = await scanTranscriptForRefs({ sessionId: 'one', path, anchor: dir, store });
  expect(result.status).toBe('unreadable');
  expect(read).not.toHaveBeenCalled();
  expect(store.labelsOf('one')).toEqual([]);
});

it('reads usage from a hard-linked transcript without an anchor', () => {
  const line = JSON.stringify({ type: 'assistant', message: { id: 'usage', model: 'fixture', usage: { input_tokens: 10, output_tokens: 1 } } });
  writeFileSync(path, line + '\n');
  linkSync(path, path + '-copy');
  const facts = vi.fn();
  const watcher = new SessionWatcher({ sessionId: 'one', eventsDir: dir, now: () => 1, onFacts: facts });
  watcher.setTranscript(path);
  watcher.poll();
  expect(facts).toHaveBeenCalledWith([expect.objectContaining({ kind: 'usage', messageId: 'usage' })]);
});

it('checks the opened descriptor when the entry changes to a directory', () => {
  writeFileSync(path, '');
  mkdirSync(path + '-directory');
  const read = vi.fn();
  race.beforeRead = read;
  race.beforeOpen = name => name.endsWith('/input') ? path + '-directory' : name;
  expect(readAppendedFrom(path, 0, 20).status).toBe('unreadable');
  expect(read, 'the descriptor is checked before any directory bytes are read').not.toHaveBeenCalled();
});

it.each(['config', 'projects', 'p'])('reads usage below a linked %s directory', name => {
  const parts = ['config', 'projects', 'p'];
  const parent = join(dir, ...parts.slice(0, parts.indexOf(name)));
  const target = join(dir, 'target');
  mkdirSync(parent, { recursive: true });
  mkdirSync(target);
  symlinkSync(target, join(parent, name));
  const project = join(dir, ...parts);
  mkdirSync(project, { recursive: true });
  const file = join(project, 'session.jsonl');
  const line = JSON.stringify({ type: 'assistant', message: { id: 'usage', model: 'fixture', usage: { input_tokens: 10, output_tokens: 1 } } });
  writeFileSync(file, line + '\n');
  const facts = vi.fn();
  const watcher = new SessionWatcher({ sessionId: 'session', eventsDir: dir, now: () => 1, onFacts: facts });
  watcher.setTranscript(file);
  watcher.poll();
  expect(facts, 'poll emits transcript usage').toHaveBeenCalledWith([expect.objectContaining({ kind: 'usage', messageId: 'usage' })]);
  const anchor = realpathSync(join(dir, 'config'));
  const anchored = join(anchor, 'projects', 'p', 'session.jsonl');
  expect(readAppendedFrom(anchored, 0, 1024, anchor).status).toBe(name === 'config' ? 'ok' : 'linked');
  expect(readAppendedFrom(file, 0, 1024, join(dir, 'other')).status).not.toBe('ok');
  expect(readAppendedFrom(file, 0, 1024), 'reader accepts the configured directory').toMatchObject({ lines: [line] });
});

it('refuses a FIFO before reading', () => {
  execFileSync('/usr/bin/mkfifo', [path]);
  expect(readAppendedFrom(path, 0, 20).status, 'FIFO is not a regular transcript').toBe('not_regular');
});

it('refuses a final link substituted after open', () => {
  writeFileSync(path, 'original\n');
  race.beforeRead = () => {
    renameSync(path, path + '-held');
    symlinkSync(path + '-held', path);
  };
  expect(readAppendedFrom(path, 0, 20).status, 'a substituted link invalidates this read').toBe('linked');
});

it('refuses exit cost from a linked transcript', () => {
  writeFileSync(path + '-target', JSON.stringify({ type: 'cost-state', totalCostUSD: 1 }) + '\n');
  symlinkSync(path + '-target', path);
  const facts = vi.fn();
  const watcher = new SessionWatcher({ sessionId: 'session', eventsDir: dir, now: () => 1, onFacts: facts });
  watcher.setTranscript(path);
  watcher.finish();
  expect(facts, 'linked transcript supplies no exit cost').not.toHaveBeenCalled();
});

it('guards the subagent directory below a linked project', () => {
  const parent = join(dir, 'config', 'projects');
  const target = join(dir, 'work');
  const project = join(parent, 'p');
  mkdirSync(parent, { recursive: true });
  mkdirSync(join(target, 'session'), { recursive: true });
  symlinkSync(target, project);
  mkdirSync(join(dir, 'elsewhere'));
  writeFileSync(join(dir, 'elsewhere', 'agent-a.jsonl'), 'data\n');
  symlinkSync(join(dir, 'elsewhere'), join(target, 'session', 'subagents'));
  const read = readAppendedFrom(join(project, 'session', 'subagents', 'agent-a.jsonl'), 0, 100);
  expect(read.status, 'a directory below the configured project cannot redirect the read').not.toBe('ok');
});

it('charges bytes read before a transcript is refused, including its checkpoint prefix', () => {
  writeFileSync(path, 'x'.repeat(500));
  const budget = { remaining: 270 };
  race.beforeRead = () => {
    renameSync(path, path + '-moved');
    symlinkSync(path + '-moved', path);
  };
  expect(readAppendedFrom(path, 300, 100, dir, true, budget).status).toBe('linked');
  expect(budget.remaining).toBe(0);
});

it('can rebuild a shortened file when the remaining budget is smaller than the old prefix', () => {
  const bytes = 'short\n';
  writeFileSync(path, bytes);
  const budget = { remaining: bytes.length };
  expect(readAppendedFrom(path, 400, 100, dir, true, budget).status).toBe('truncated');
  expect(budget.remaining).toBe(bytes.length);
  expect(readAppendedFrom(path, 0, 100, dir, true, budget)).toMatchObject({ status: 'ok', lines: ['short'] });
  expect(budget.remaining).toBe(0);
});
