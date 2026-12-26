import { constants, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { readRegularFile } from './fsio';
import { readTailLines } from '../agents/normalise/outcomeCheck';
import { transcriptMetaFinished } from '../agents/transcriptFiles';
import { SessionWatcher } from '../usage/SessionWatcher';

const fake = vi.hoisted(() => ({ special: false, flags: [] as number[], beforeRead: undefined as (() => void) | undefined }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs,
    openSync: (path: string, flags: number) => {
      fake.flags.push(flags);
      return fs.openSync(path, flags);
    },
    fstatSync: (...args: Parameters<typeof fs.fstatSync>) => {
      const stat = fs.fstatSync(...args);
      return fake.special ? Object.assign(stat, { isFile: () => false }) : stat;
    },
    readSync: (...args: Parameters<typeof fs.readSync>) => {
      const before = fake.beforeRead;
      fake.beforeRead = undefined;
      before?.();
      return fs.readSync(...args);
    },
  };
});
const root = realpathSync(mkdtempSync(join(tmpdir(), 'regular-reads-')));
afterEach(() => { fake.special = false; fake.flags = []; fake.beforeRead = undefined; });
afterAll(() => rmSync(root, { recursive: true, force: true }));

it('opens without following or waiting and rejects simulated pipes and devices', () => {
  const path = join(root, 'special');
  writeFileSync(path, 'payload');
  fake.special = true;
  expect(readRegularFile(path, 100)).toBeUndefined();
  const flags = fake.flags.at(-1)!;
  expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
  expect(flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
});

it('bounds a whole read and keeps the requested tail', () => {
  const path = join(root, 'large');
  writeFileSync(path, 'abcdef');
  const read = vi.fn();
  fake.beforeRead = read;
  expect(readRegularFile(path, 5)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  fake.beforeRead = undefined;
  expect(readRegularFile(path, 3, true)?.bytes.toString()).toBe('def');
});

it('refuses file links, directory links and files with another name', () => {
  const path = join(root, 'original');
  writeFileSync(path, 'text');
  symlinkSync(path, join(root, 'link'));
  linkSync(path, join(root, 'hard'));
  mkdirSync(join(root, 'actual'));
  writeFileSync(join(root, 'actual', 'text'), 'text');
  symlinkSync(join(root, 'actual'), join(root, 'directory'));
  for (const name of ['original', 'link', 'hard', 'directory/text']) expect(readRegularFile(join(root, name), 100)).toBeUndefined();
});

it('reads the checked descriptor after its file name changes', () => {
  const path = join(root, 'race');
  const outside = join(root, 'outside');
  writeFileSync(path, 'intended');
  writeFileSync(outside, 'other');
  fake.beforeRead = () => { renameSync(path, `${path}-old`); symlinkSync(outside, path); };
  expect(readRegularFile(path, 100)?.bytes.toString()).toBe('intended');
});

it('applies regular-file checks to metadata, status snapshots and outcome tails', () => {
  const project = join(root, 'project');
  mkdirSync(join(project, 's', 'subagents'), { recursive: true });
  const transcript = join(project, 's.jsonl');
  const meta = join(project, 's', 'subagents', 'agent-a.meta.json');
  writeFileSync(transcript, 'tail\n');
  writeFileSync(meta, '{"finished":true}');
  writeFileSync(join(root, 'status.snapshot'), '{"cost":{"total_cost_usd":0.5}}');
  const facts = vi.fn();
  const watcher = new SessionWatcher({ sessionId: 's', eventsDir: root, now: () => 1, onFacts: facts });
  watcher.setTranscript(transcript);
  expect(watcher.agentFinished('a')).toBe(true);
  expect(transcriptMetaFinished(meta.replace('.meta.json', '.jsonl'))).toBe(true);
  fake.special = true;
  expect(watcher.agentFinished('a')).toBe(false);
  expect(transcriptMetaFinished(meta.replace('.meta.json', '.jsonl'))).toBe(false);
  expect(readTailLines(transcript)).toBeUndefined();
  watcher.poll();
  expect(facts).not.toHaveBeenCalled();
  fake.special = false;
  truncateSync(meta, 1024 * 1024 + 1);
  truncateSync(join(root, 'status.snapshot'), 1024 * 1024 + 1);
  expect(watcher.agentFinished('a')).toBe(false);
  expect(transcriptMetaFinished(meta.replace('.meta.json', '.jsonl'))).toBe(false);
  watcher.poll();
  expect(facts).not.toHaveBeenCalled();
});
