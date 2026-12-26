import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SessionWatcher } from '../usage/SessionWatcher';
import { HookInbox, withInboxDirectory } from './HookInbox';

const roots: string[] = [];
const inboxes: HookInbox[] = [];
afterEach(() => {
  for (const inbox of inboxes.splice(0)) inbox.dispose();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-reads-')));
  roots.push(root);
  const dir = join(root, 'events');
  const seen: unknown[] = [];
  const inbox = new HookInbox(dir, record => seen.push(record));
  inboxes.push(inbox);
  return { root, dir, seen, inbox };
}

it('reads and cleans only the launch directory after replacement', () => {
  const { root, dir, seen, inbox } = setup();
  const victim = join(root, 'victim');
  mkdirSync(victim);
  writeFileSync(join(victim, 'record.json'), '{"outside":true}');
  writeFileSync(join(victim, 'tmp-old'), 'keep');
  utimesSync(join(victim, 'tmp-old'), 0, 0);
  const moved = join(root, 'moved');
  renameSync(dir, moved);
  symlinkSync(victim, dir);
  writeFileSync(join(moved, 'record.json'), '{"inside":true}');
  inbox.drain();
  new SessionWatcher({ sessionId: 's', eventsDir: dir, now: () => Date.now(), onFacts: () => {} }).poll();
  inbox.dispose();
  expect(seen).toEqual([{ inside: true }]);
  expect(existsSync(join(victim, 'record.json'))).toBe(true);
  expect(existsSync(join(victim, 'tmp-old'))).toBe(true);
});

it('drops unreadable and oversized entries and skips directories for the lifetime of the inbox', () => {
  const { root, dir, seen, inbox } = setup();
  writeFileSync(join(root, 'outside'), '{"outside":true}');
  symlinkSync(join(root, 'outside'), join(dir, 'link.json'));
  symlinkSync(join(root, 'absent'), join(dir, 'dangling.json'));
  symlinkSync(root, join(dir, 'directory-link.json'));
  writeFileSync(join(dir, 'huge.json'), '{}');
  truncateSync(join(dir, 'huge.json'), 16 * 1024 * 1024 + 1);
  mkdirSync(join(dir, 'directory.json'));
  writeFileSync(join(dir, 'broken.json'), '{');
  writeFileSync(join(dir, 'large-record.json'), JSON.stringify({ pad: 'x'.repeat(16 * 1024 * 1024) }));
  inbox.drain();
  expect(seen).toEqual([]);
  for (const name of ['link.json', 'dangling.json', 'directory-link.json', 'huge.json', 'broken.json', 'large-record.json']) expect(existsSync(join(dir, name))).toBe(false);
  renameSync(join(dir, 'directory.json'), join(dir, 'saved'));
  writeFileSync(join(dir, 'directory.json'), '{"replacement":true}');
  inbox.drain();
  expect(seen).toEqual([]);
});

it('refuses a linked directory at construction without touching its contents', () => {
  const { root } = setup();
  const victim = join(root, 'victim');
  mkdirSync(victim);
  writeFileSync(join(victim, 'record.json'), '{}');
  const linked = join(root, 'linked');
  symlinkSync(victim, linked);
  expect(() => new HookInbox(linked, () => {})).toThrow();
  expect(existsSync(join(victim, 'record.json'))).toBe(true);
});

it('keeps stale directories and removes stale files through the launch directory', () => {
  const { dir } = setup();
  mkdirSync(join(dir, 'tmp-dir'));
  writeFileSync(join(dir, 'tmp-dir', 'keep'), 'keep');
  writeFileSync(join(dir, 'tmp-file'), 'old');
  for (const name of ['tmp-dir', 'tmp-file']) utimesSync(join(dir, name), 0, 0);
  let now = Date.now();
  const watcher = new SessionWatcher({ sessionId: 's', eventsDir: dir, now: () => now, onFacts: () => {} });
  watcher.poll();
  expect(existsSync(join(dir, 'tmp-dir', 'keep'))).toBe(true);
  expect(existsSync(join(dir, 'tmp-file'))).toBe(false);
  renameSync(join(dir, 'tmp-dir'), join(dir, 'saved-dir'));
  writeFileSync(join(dir, 'tmp-dir'), 'replacement');
  utimesSync(join(dir, 'tmp-dir'), 0, 0);
  now += 61_000;
  watcher.poll();
  expect(existsSync(join(dir, 'tmp-dir'))).toBe(true);
});

it('works below a data directory that the user reaches through a link and refuses a link below it', () => {
  const { root } = setup();
  mkdirSync(join(root, 'disk', 'data'), { recursive: true });
  symlinkSync(join(root, 'disk'), join(root, 'home'));
  const dir = join(root, 'home', 'data', 'session-events', 's1');
  const seen: unknown[] = [];
  const inbox = new HookInbox(dir, record => seen.push(record));
  inboxes.push(inbox);
  writeFileSync(join(dir, 'record.json'), '{"n":1}');
  inbox.drain();
  expect(seen, 'the hook of the session').toEqual([{ n: 1 }]);
  mkdirSync(join(root, 'victim'));
  symlinkSync(join(root, 'victim'), join(root, 'disk', 'data', 'linked-events'));
  expect(() => new HookInbox(join(root, 'home', 'data', 'linked-events', 's1'), () => {}), 'a link in the data directory').toThrow();
  expect(readdirSync(join(root, 'victim')), 'nothing is created behind the link').toEqual([]);
});

it('closes the directory at the last drain, keeps the snapshot readable and opens a fresh one at a resume', () => {
  const { root } = setup();
  const open = (): number => readdirSync('/dev/fd').length;
  const before = open();
  const seen: unknown[] = [];
  for (let launch = 0; launch < 20; launch++) {
    const dir = join(root, 'events', `s${launch % 4}`);
    const inbox = new HookInbox(dir, record => seen.push(record));
    writeFileSync(join(dir, 'record.json'), `{"launch":${launch}}`);
    writeFileSync(join(dir, 'status.snapshot'), String(launch));
    inbox.stop();
    inbox.stop();
    expect(withInboxDirectory(dir, path => existsSync(join(path, 'status.snapshot'))), 'the snapshot after the end of the session').toBe(true);
    // A replaced directory is a link for a reader that no session holds.
    renameSync(dir, `${dir}-saved`);
    symlinkSync(`${dir}-saved`, dir);
    expect(withInboxDirectory(dir, () => true), 'a link in place of the directory of an ended session').toBeUndefined();
    rmSync(dir);
    renameSync(`${dir}-saved`, dir);
  }
  expect(seen, 'one record per launch').toEqual(Array.from({ length: 20 }, (_, launch) => ({ launch })));
  expect(open(), 'open descriptors after the launches').toBe(before);
});

it('delivers each record once when a record ends the session', () => {
  const { root } = setup();
  const dir = join(root, 'events', 'ending');
  const seen: unknown[] = [];
  const inbox: HookInbox = new HookInbox(dir, record => {
    seen.push(record);
    inbox.stop();
  });
  for (const n of [1, 2, 3]) {
    writeFileSync(join(dir, `${n}.json`), String(n));
    utimesSync(join(dir, `${n}.json`), n, n);
  }
  inbox.drain();
  inbox.dispose();
  expect(seen, 'the records in their order').toEqual([1, 2, 3]);
});
