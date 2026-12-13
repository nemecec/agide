import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands';
import { createAppEventBus } from '../../core/events';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { projectFolderOf } from '../../core/session/projectFolder';
import { containerClaudeDir } from '../../core/session/profileLaunch';
import { SessionRefsTailer } from '../../core/sessionrefs/tailer';
import * as files from '../../core/sessionrefs/tailerFiles';
import { openStore } from '../../core/store';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import * as reader from '../../core/usage/readAppended';
import * as profiles from './profile';
import * as refs from './sessionrefs';

const MIB = 1024 * 1024;
const OLDEST = '2026-03-01T10:00:00.000Z';
const OLDER = '2026-03-02T10:00:00.000Z';
const NEWER = '2026-03-03T10:00:00.000Z';
const NEWEST = '2026-03-04T10:00:00.000Z';

afterEach(() => vi.restoreAllMocks());

const turn = (content: string) => JSON.stringify({ type: 'user', message: { content } }) + '\n';

/** A transcript whose first slice ends after `first` and whose second slice holds `second`. */
function twoSlices(first: string, second: string) {
  const head = turn(first);
  return head + ' '.repeat(MIB - head.length - 1) + '\n' + turn(second);
}

/** A `nextTurn` that waits until the test lets it through. */
function gate() {
  const waiting: (() => void)[] = [];
  let opened = false;
  return {
    nextTurn: () => opened ? Promise.resolve() : new Promise<void>(resolve => { waiting.push(resolve); }),
    release: () => { waiting.shift()?.(); },
    open: () => { opened = true; for (const resolve of waiting.splice(0)) resolve(); },
  };
}

async function rig() {
  vi.useFakeTimers({ toFake: ['Date'] });
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'refs-backfill-')));
  const ctx = { db: openStore(join(dataDir, 'refs.db')), dataDir, events: createAppEventBus(), commands: new CommandRegistry() };
  const profile = await profiles.init(ctx);
  const config = join(dataDir, 'config');
  profile.service.store.updateSettings(profile.service.id, { claudeConfig: { mode: 'directory', path: config } });
  const sessions = new FakeSessionService();
  const handles: ReturnType<typeof refs.init>[] = [];
  const projectOf = (cwd: string) => join(config, 'projects', projectFolderOf(cwd));
  function workdir(name: string) {
    const path = join(dataDir, name);
    mkdirSync(path);
    mkdirSync(projectOf(path), { recursive: true });
    return path;
  }
  const cwd = workdir('work');
  const transcript = (id: string, dir = cwd) => join(projectOf(dir), id + '.jsonl');
  function adopt(id: string, at = OLDEST, dir = cwd) {
    vi.setSystemTime(new Date(at));
    return sessions.adopt({ id, folderId: 'work', cwd: dir, title: 'Earlier session' });
  }
  function start(nextTurn: () => Promise<void> = async () => {}, startedByTask = false) {
    const handle = refs.init(ctx, { tree: new InMemoryTreeService(), profile: profile.service, sessions, startedByTask: () => startedByTask,
      nextTurn, every: () => () => {} });
    handles.push(handle);
    return handle;
  }
  function reads() {
    const spy = vi.spyOn(reader, 'readAppendedFrom');
    return Object.assign(() => spy.mock.calls.map(call => basename(String(call[0]), '.jsonl')), { spy });
  }
  const inspections = () => {
    const spy = vi.spyOn(files, 'inspectTranscript');
    return () => spy.mock.calls.map(call => basename(String(call[0]), '.jsonl'));
  };
  onTestFinished(async () => {
    vi.useRealTimers();
    for (const handle of handles) await handle.dispose();
    await profile.dispose?.();
    ctx.db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { sessions, profile: profile.service, dataDir, config, cwd, workdir, transcript, adopt, start, reads, inspections };
}

it('indexes an exited session that has a transcript and no row', async () => {
  const f = await rig();
  const text = turn('Look at DEMO-1 and https://github.com/example/repo/pull/7');
  f.adopt('earlier');
  writeFileSync(f.transcript('earlier'), text);
  const { service } = f.start();
  await service.idle();
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the Jira key').toEqual(['earlier']);
  expect(service.store.find({ ref: 'example/repo#7' }), 'sessions that mention the pull request').toEqual(['earlier']);
  expect(service.store.hasScanned('earlier'), 'the session has a checkpoint row').toBe(true);
  expect(service.store.offsetOf('earlier'), 'the checkpoint names the file and ends at its end')
    .toMatchObject({ path: f.transcript('earlier'), offset: Buffer.byteLength(text) });
});

it('starts after init has returned and does not hold init back', async () => {
  const f = await rig();
  f.adopt('earlier');
  writeFileSync(f.transcript('earlier'), turn('DEMO-1'));
  const read = f.reads();
  const turns = gate();
  const { service } = f.start(turns.nextTurn);
  await scheduler.yield();
  expect(read(), 'files read before the first turn').toEqual([]);
  expect(service.store.hasScanned('earlier'), 'the session has no row before the first turn').toBe(false);
  turns.open();
  await service.idle();
  expect(read(), 'files read after the turns are let through').toEqual(['earlier']);
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the Jira key').toEqual(['earlier']);
});

it('leaves a running session to the tailer', async () => {
  const f = await rig();
  await f.sessions.create({ id: 'live', folderId: 'work', cwd: f.cwd });
  writeFileSync(f.transcript('live'), turn('DEMO-1'));
  const read = f.reads();
  const { service } = f.start();
  await service.idle();
  expect(read(), 'files read for a running session').toEqual([]);
  expect(service.store.hasScanned('live'), 'a running session has no row from the pass').toBe(false);
});

it('does not read a session whose row ends at the end of the file', async () => {
  const f = await rig();
  f.adopt('earlier');
  const text = turn('DEMO-1');
  writeFileSync(f.transcript('earlier'), text);
  const read = f.reads();
  const first = f.start();
  await first.service.idle();
  await first.dispose();
  expect(read(), 'files read by the first start').toEqual(['earlier']);
  const second = f.start();
  await second.service.idle();
  expect(read(), 'files read after the second start').toEqual(['earlier']);
  expect(second.service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the Jira key').toEqual(['earlier']);
  expect(second.service.store.offsetOf('earlier')?.offset, 'the offset of the complete row').toBe(Buffer.byteLength(text));
});

it('completes a scan that a quit cut off at the next start', async () => {
  const f = await rig();
  f.adopt('cut');
  const text = twoSlices('DEMO-1', 'DEMO-2');
  writeFileSync(f.transcript('cut'), text);
  const turns = gate();
  const first = f.start(turns.nextTurn);
  await scheduler.yield();
  turns.release();
  await scheduler.yield();
  expect(first.service.store.offsetOf('cut')?.offset, 'the first slice is committed before the quit').toBe(MIB);
  await first.dispose();
  turns.open();
  await first.service.idle();
  expect(first.service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key of the second slice after the quit').toEqual([]);
  const read = f.reads();
  const second = f.start();
  await second.service.idle();
  expect(read.spy.mock.calls.map(call => call[1]), 'offsets that the second start reads from').toEqual([MIB]);
  expect(second.service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key of the second slice').toEqual(['cut']);
  expect(second.service.store.labelsOf('cut').map(label => label.refKey), 'labels of the session').toEqual(['DEMO-1', 'DEMO-2']);
  expect(second.service.store.offsetOf('cut')?.offset, 'the offset after the second start').toBe(Buffer.byteLength(text));
});

it('takes a session whose transcript grew after a complete row', async () => {
  const f = await rig();
  f.adopt('grown');
  writeFileSync(f.transcript('grown'), turn('DEMO-1'));
  const first = f.start();
  await first.service.idle();
  await first.dispose();
  appendFileSync(f.transcript('grown'), turn('DEMO-2'));
  const second = f.start();
  await second.service.idle();
  expect(second.service.store.labelsOf('grown').map(label => label.refKey), 'labels of the session').toEqual(['DEMO-1', 'DEMO-2']);
  expect(second.service.store.offsetOf('grown')?.offset, 'the offset after the second start')
    .toBe(Buffer.byteLength(turn('DEMO-1') + turn('DEMO-2')));
});

it('leaves a row on another file to the tailer, even when its offset is below the size of the candidate file', async () => {
  const f = await rig();
  f.adopt('moved');
  const elsewhere = join(f.config, 'projects', 'elsewhere');
  mkdirSync(elsewhere);
  const other = join(elsewhere, 'moved.jsonl');
  writeFileSync(other, turn('DEMO-1'));
  writeFileSync(f.transcript('moved'), turn('DEMO-1') + turn('DEMO-2'));
  const read = f.reads();
  const turns = gate();
  const { service } = f.start(turns.nextTurn);
  await service.scanTranscript('moved', other, { anchor: f.config, startedByTask: false, jiraProjectKeys: [] });
  turns.open();
  await service.idle();
  expect(read(), 'reads made: the scan of the other file only').toEqual(['moved']);
  expect(service.store.offsetOf('moved')?.path, 'the file of the checkpoint').toBe(other);
  expect(service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key that only the candidate file holds').toEqual([]);
});

it('skips a session whose row lies beyond the end of the file', async () => {
  const f = await rig();
  f.adopt('rewound');
  writeFileSync(f.transcript('rewound'), turn('DEMO-1'));
  const read = f.reads();
  const turns = gate();
  const { service } = f.start(turns.nextTurn);
  const beyond = Buffer.byteLength(turn('DEMO-1')) + 100;
  service.store.commitScan('rewound', { removed: [], updated: [] }, { path: f.transcript('rewound'), offset: beyond, mtimeMs: 0 });
  turns.open();
  await service.idle();
  expect(read(), 'files read for a row beyond the end of the file').toEqual([]);
  expect(service.store.offsetOf('rewound')?.offset, 'the offset of the row').toBe(beyond);
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the Jira key').toEqual([]);
});

it('skips a session whose id is not a valid session id', async () => {
  const f = await rig();
  const earlier = f.adopt('earlier');
  const hostile = { ...earlier, id: '../planted' };
  const list = f.sessions.list.bind(f.sessions);
  const get = f.sessions.get.bind(f.sessions);
  vi.spyOn(f.sessions, 'list').mockImplementation(() => [...list(), hostile]);
  vi.spyOn(f.sessions, 'get').mockImplementation(id => id === hostile.id ? hostile : get(id));
  writeFileSync(f.transcript('earlier'), turn('DEMO-1'));
  writeFileSync(join(f.config, 'projects', 'planted.jsonl'), turn('DEMO-9'));
  const { service } = f.start();
  await service.idle();
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the key of the valid session').toEqual(['earlier']);
  expect(service.store.find({ ref: 'DEMO-9' }), 'sessions that mention the key of the planted file').toEqual([]);
  expect(service.store.hasScanned('../planted'), 'the invalid id has no row').toBe(false);
});

it('indexes the newest session first', async () => {
  const f = await rig();
  for (const [id, at] of [['middle', OLDER], ['oldest', OLDEST], ['newest', NEWEST], ['newer', NEWER]] as const) {
    f.adopt(id, at);
    writeFileSync(f.transcript(id), turn('DEMO-1'));
  }
  const started: string[] = [];
  const original = SessionRefsTailer.prototype.scanTranscript;
  vi.spyOn(SessionRefsTailer.prototype, 'scanTranscript').mockImplementation(function (this: SessionRefsTailer, id, path, context) {
    started.push(id);
    return original.call(this, id, path, context);
  });
  const { service } = f.start();
  await service.idle();
  expect(started, 'order in which the sessions are scanned').toEqual(['newest', 'newer', 'middle', 'oldest']);
});

it('finishes one session before it starts the next', async () => {
  const f = await rig();
  f.adopt('first', NEWER);
  f.adopt('second', OLDER);
  writeFileSync(f.transcript('first'), turn('DEMO-1'));
  writeFileSync(f.transcript('second'), turn('DEMO-2'));
  const started: string[] = [];
  const hold = Promise.withResolvers<void>();
  const original = SessionRefsTailer.prototype.scanTranscript;
  vi.spyOn(SessionRefsTailer.prototype, 'scanTranscript').mockImplementation(function (this: SessionRefsTailer, id, path, context) {
    started.push(id);
    const work = original.call(this, id, path, context);
    return started.length === 1 ? hold.promise.then(() => work) : work;
  });
  const { service } = f.start();
  await scheduler.yield();
  expect(started, 'sessions started while the first scan is held').toEqual(['first']);
  hold.resolve();
  await service.idle();
  expect(started, 'sessions started after the first scan ends').toEqual(['first', 'second']);
  expect(service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key of the second session').toEqual(['second']);
});

it('leaves a session without a transcript unindexed, goes on, and tries it again at the next start', async () => {
  const f = await rig();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.adopt('missing', NEWER);
  f.adopt('present', OLDER);
  writeFileSync(f.transcript('present'), turn('DEMO-2'));
  const inspected = f.inspections();
  const first = f.start();
  await first.service.idle();
  expect(first.service.store.hasScanned('missing'), 'the session without a transcript has no row').toBe(false);
  expect(first.service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key of the session after it').toEqual(['present']);
  expect(inspected().filter(id => id === 'missing'), 'inspections of the missing transcript in one pass').toHaveLength(1);
  writeFileSync(f.transcript('missing'), turn('DEMO-1'));
  await first.dispose();
  const second = f.start();
  await second.service.idle();
  expect(second.service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the key once the transcript exists').toEqual(['missing']);
  expect(warn, 'warnings for a missing transcript').not.toHaveBeenCalled();
});

it('refuses a linked transcript, a hard-linked one and a project folder that leads outside', async () => {
  const f = await rig();
  const outside = join(f.dataDir, 'outside');
  mkdirSync(outside);
  const planted = (name: string, key: string) => {
    const path = join(outside, name);
    writeFileSync(path, turn(key));
    return path;
  };
  f.adopt('symbolic', NEWEST);
  symlinkSync(planted('symbolic.jsonl', 'DEMO-1'), f.transcript('symbolic'));
  f.adopt('hard', NEWER);
  linkSync(planted('hard.jsonl', 'DEMO-2'), f.transcript('hard'));
  const led = join(f.dataDir, 'led');
  mkdirSync(led);
  mkdirSync(join(outside, 'project'));
  writeFileSync(join(outside, 'project', 'led.jsonl'), turn('DEMO-3'));
  symlinkSync(join(outside, 'project'), join(f.config, 'projects', projectFolderOf(led)));
  f.adopt('led', OLDER, led);
  f.adopt('good', OLDEST);
  writeFileSync(f.transcript('good'), turn('DEMO-4'));
  const read = f.reads();
  const { service } = f.start();
  await service.idle();
  expect(read(), 'files the reader opened').toEqual(['good']);
  for (const id of ['symbolic', 'hard', 'led']) expect(service.store.hasScanned(id), 'row of the refused session ' + id).toBe(false);
  expect(service.store.find({ ref: 'DEMO-4' }), 'sessions that mention the key of the good session').toEqual(['good']);
  for (const key of ['DEMO-1', 'DEMO-2', 'DEMO-3']) expect(service.store.find({ ref: key }), 'sessions that mention ' + key).toEqual([]);
});

it('names the project folder by the real working directory and by the stored one when the real path does not resolve', async () => {
  const f = await rig();
  const real = f.workdir('real');
  const link = join(f.dataDir, 'link');
  symlinkSync(real, link);
  await f.sessions.create({ id: 'viaLink', folderId: 'work', cwd: link });
  await f.sessions.stop('viaLink');
  writeFileSync(f.transcript('viaLink', real), turn('DEMO-1'));
  const gone = f.workdir('gone');
  f.adopt('goneSession', OLDEST, gone);
  writeFileSync(f.transcript('goneSession', gone), turn('DEMO-2'));
  rmdirSync(gone);
  const { service } = f.start();
  await service.idle();
  expect(service.store.find({ ref: 'DEMO-1' }), 'session found through the real path of its working directory').toEqual(['viaLink']);
  expect(service.store.find({ ref: 'DEMO-2' }), 'session found through its stored working directory').toEqual(['goneSession']);
});

it.each(['stopPolling', 'dispose'] as const)('starts no session when %s comes before the pass', async method => {
  const f = await rig();
  f.adopt('earlier');
  writeFileSync(f.transcript('earlier'), turn('DEMO-1'));
  const inspected = f.inspections();
  const turns = gate();
  const handle = f.start(turns.nextTurn);
  const checked = vi.spyOn(handle.service.store, 'offsetOf');
  await scheduler.yield();
  await handle[method]();
  turns.open();
  await handle.service.idle();
  expect(checked, 'lookups of the checkpoint after the stop').not.toHaveBeenCalled();
  expect(inspected(), 'files inspected after the stop').toEqual([]);
  expect(handle.service.store.hasScanned('earlier'), 'the session has no row after the stop').toBe(false);
});

it.each(['stopPolling', 'dispose'] as const)('aborts the scan in progress and starts no further session when %s is called', async method => {
  const f = await rig();
  f.adopt('first', NEWER);
  f.adopt('second', OLDER);
  writeFileSync(f.transcript('first'), twoSlices('DEMO-1', 'DEMO-2'));
  writeFileSync(f.transcript('second'), turn('DEMO-3'));
  const inspected = f.inspections();
  const read = f.reads();
  const turns = gate();
  const handle = f.start(turns.nextTurn);
  await scheduler.yield();
  turns.release();
  await scheduler.yield();
  expect(handle.service.store.offsetOf('first')?.offset, 'the first slice is committed').toBe(MIB);
  await handle[method]();
  turns.open();
  await handle.service.idle();
  expect(handle.service.store.offsetOf('first')?.offset, 'the offset after the stop').toBe(MIB);
  expect(handle.service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key of the second slice').toEqual([]);
  expect(handle.service.store.hasScanned('second'), 'the later session has no row').toBe(false);
  expect(inspected(), 'files inspected').toEqual(['first']);
  expect(read(), 'files read').toEqual(['first']);
});

it('logs a failed session without its details and goes on with the next one', async () => {
  const f = await rig();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.adopt('failing', NEWER);
  f.adopt('fine', OLDER);
  writeFileSync(f.transcript('failing'), turn('DEMO-1'));
  writeFileSync(f.transcript('fine'), turn('DEMO-2'));
  const read = f.reads();
  read.spy.mockImplementationOnce(() => { throw new Error('unreadable ' + f.transcript('failing')); });
  const { service } = f.start();
  await service.idle();
  expect(warn.mock.calls, 'warnings logged').toEqual([['Session reference scan failed.']]);
  expect(service.store.hasScanned('failing'), 'the failed session has no row').toBe(false);
  expect(service.store.find({ ref: 'DEMO-2' }), 'sessions that mention the key of the next session').toEqual(['fine']);
});

it('indexes a session that was created and ended before its first poll at the next start', async () => {
  const f = await rig();
  await f.sessions.create({ id: 'brief', folderId: 'work', cwd: f.cwd });
  const first = f.start();
  await f.sessions.stop('brief');
  await first.service.idle();
  expect(first.service.store.hasScanned('brief'), 'the session that ended before its transcript existed has no row').toBe(false);
  writeFileSync(f.transcript('brief'), turn('DEMO-1'));
  await first.dispose();
  const second = f.start();
  await second.service.idle();
  expect(second.service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the key after the next start').toEqual(['brief']);
});

it('leaves a session that starts running during the pass to the tailer', async () => {
  const f = await rig();
  f.adopt('first', NEWER);
  f.adopt('second', OLDER);
  writeFileSync(f.transcript('first'), turn('DEMO-1'));
  writeFileSync(f.transcript('second'), turn('DEMO-2'));
  const hold = Promise.withResolvers<void>();
  const original = SessionRefsTailer.prototype.scanTranscript;
  const started: string[] = [];
  vi.spyOn(SessionRefsTailer.prototype, 'scanTranscript').mockImplementation(function (this: SessionRefsTailer, id, path, context) {
    started.push(id);
    const work = original.call(this, id, path, context);
    return started.length === 1 ? hold.promise.then(() => work) : work;
  });
  const { service } = f.start();
  await scheduler.yield();
  await f.sessions.resume('second');
  hold.resolve();
  await service.idle();
  expect(started, 'sessions the pass started').toEqual(['first']);
  expect(service.store.hasScanned('second'), 'the session that runs has no row from the pass').toBe(false);
});

it('keeps the labels and the checkpoint of one session whole when it ends during its own backfill', async () => {
  const f = await rig();
  f.adopt('resumed');
  const text = twoSlices('DEMO-1', 'DEMO-2');
  writeFileSync(f.transcript('resumed'), text);
  const read = f.reads();
  const turns = gate();
  const { service } = f.start(turns.nextTurn);
  await scheduler.yield();
  turns.release();
  await scheduler.yield();
  expect(service.store.offsetOf('resumed')?.offset, 'the first slice is committed').toBe(MIB);
  await f.sessions.resume('resumed');
  await f.sessions.stop('resumed');
  turns.open();
  await service.idle();
  expect(service.store.labelsOf('resumed').map(label => label.refKey), 'each label once').toEqual(['DEMO-1', 'DEMO-2']);
  expect(service.store.offsetOf('resumed')?.offset, 'the offset after both scans').toBe(Buffer.byteLength(text));
  expect(read(), 'reads of the file: two slices and the exit scan').toEqual(['resumed', 'resumed', 'resumed']);
});

it('leaves a session to the scan that has it queued already', async () => {
  const f = await rig();
  f.adopt('imported', NEWER);
  f.adopt('other', OLDER);
  writeFileSync(f.transcript('imported'), turn('DEMO-1'));
  writeFileSync(f.transcript('other'), turn('DEMO-2'));
  const read = f.reads();
  const turns = gate();
  const { service } = f.start(turns.nextTurn);
  const context = { anchor: f.config, startedByTask: false, jiraProjectKeys: [] };
  const blocking = service.scanTranscript('other', f.transcript('other'), context);
  const queued = service.scanTranscript('imported', f.transcript('imported'), context);
  await scheduler.yield();
  turns.release();
  await scheduler.yield();
  turns.open();
  await Promise.all([blocking, queued, service.idle()]);
  expect(read().filter(id => id === 'imported'), 'reads of the session that has a scan queued').toHaveLength(1);
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions that mention the key').toEqual(['imported']);
});

it('applies the Jira project list and the task start flag of the profile to the pass', async () => {
  const f = await rig();
  f.profile.store.updateSettings(f.profile.id, { sessionrefs: { jiraProjectKeys: ['DEMO'] } });
  f.adopt('earlier');
  writeFileSync(f.transcript('earlier'), turn('Review example/repo#1') + turn('DEMO-1 OTHER-2'));
  const { service } = f.start(undefined, true);
  await service.idle();
  expect(service.store.labelsOf('earlier').map(row => [row.refKey, row.relation, row.inUserMessage]),
    'labels with the key list applied and the composed first prompt excluded').toEqual([
    ['example/repo#1', 'mentioned', false], ['DEMO-1', 'mentioned', true],
  ]);
});

it('reads the configuration folder that the profile settings name', async () => {
  const f = await rig();
  f.profile.store.updateSettings(f.profile.id, { isolation: { provider: 'container' } });
  const folder = join(containerClaudeDir(f.dataDir), 'projects', projectFolderOf(f.cwd));
  mkdirSync(folder, { recursive: true });
  f.adopt('earlier');
  writeFileSync(join(folder, 'earlier.jsonl'), turn('DEMO-1'));
  const { service } = f.start();
  await service.idle();
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions found in the folder of the container provider').toEqual(['earlier']);
});

it('indexes nothing when the profile keeps no local configuration folder', async () => {
  const f = await rig();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.profile.store.updateSettings(f.profile.id, { isolation: { provider: 'ssh' } });
  f.adopt('earlier');
  writeFileSync(f.transcript('earlier'), turn('DEMO-1'));
  const read = f.reads();
  const { service } = f.start();
  await service.idle();
  expect(read(), 'files read without a local configuration folder').toEqual([]);
  expect(warn, 'warnings without a local configuration folder').not.toHaveBeenCalled();
});

it('takes one turn between two sessions, also when their transcripts are missing', async () => {
  const f = await rig();
  f.adopt('none-1', NEWEST);
  f.adopt('none-2', NEWER);
  f.adopt('none-3', OLDER);
  f.adopt('present', OLDEST);
  writeFileSync(f.transcript('present'), turn('DEMO-1'));
  const inspected = f.inspections();
  const turns = gate();
  const { service } = f.start(turns.nextTurn);
  const letOneThrough = async () => {
    turns.release();
    await scheduler.yield();
  };
  await scheduler.yield();
  expect(inspected(), 'files inspected before the first turn').toEqual([]);
  await letOneThrough();
  expect(inspected(), 'files inspected after one turn').toEqual(['none-1']);
  await letOneThrough();
  expect(inspected(), 'files inspected after two turns').toEqual(['none-1', 'none-2']);
  await letOneThrough();
  expect(inspected(), 'files inspected after three turns').toEqual(['none-1', 'none-2', 'none-3']);
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions found before the last turn').toEqual([]);
  await letOneThrough();
  expect(inspected(), 'files inspected after four turns').toEqual(['none-1', 'none-2', 'none-3', 'present']);
  expect(service.store.find({ ref: 'DEMO-1' }), 'sessions found after the last turn').toEqual(['present']);
  turns.open();
  await service.idle();
});
