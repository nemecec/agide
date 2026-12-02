import { afterEach, describe, expect, it } from 'vitest';
import { enclosingSymbol } from '../../editor/symbols';
import { openStore, type Database } from '../../store/Store';
import { catalogueReason } from '../fakes/fakes';
import { captureFixture, policySnapshot } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import type { ChangesetRecord, ThreadRecord } from '../schemas';
import { FakeBlobReader } from '../threads/threadFixtures';
import type { ReviewCaller } from '../types';
import { persistentRig, type PersistentRig } from './persistentRig';

const UI: ReviewCaller = { kind: 'ui' };
const WORKER: ReviewCaller = { kind: 'session', sessionId: 'session-worker', folderId: 'folder-user' };
const NO_CHECK = policySnapshot(reviewPolicySchema.parse({ version: 1 }), 'threads-none');
const SOURCE = ['keep', 'new threads', 'export function outer() {', '  const a = 1;', '  const b = 2;', '}', ''].join('\n');

let rigs: PersistentRig[] = [];
let dbs: Database[] = [];
afterEach(async () => {
  for (const rig of rigs) await rig.stop();
  for (const db of dbs) db.close();
  rigs = [];
  dbs = [];
});

const counterClock = (): (() => string) => {
  let at = Date.parse('2026-11-21T10:00:00.000Z');
  return () => new Date((at += 1_000)).toISOString();
};

/** A manager over `db` with the blob reader and the symbol rule of the review module; opening a second one on the same database is the restart. */
function open(db: Database, blobs: FakeBlobReader, clock: () => string): PersistentRig {
  const rig = persistentRig(db, { clock, blobs, symbolOf: enclosingSymbol });
  rig.store.putPolicy(NO_CHECK);
  rig.rules.set('worker', [catalogueReason('config.git', { subject: '.gitattributes' })]);
  rigs.push(rig);
  return rig;
}

async function until(rig: PersistentRig, id: string, what: string): Promise<ChangesetRecord> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const found = rig.store.get(id)!;
    if (found.state === 'awaiting_human') return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; ${found.state}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const read = (rig: PersistentRig, changesetId: string): ThreadRecord[] => rig.manager.threads(changesetId as never, UI);

describe('review threads across a restart of the persistent manager', () => {
  it('shows a thread again with its snapshot, its anchor, its messages and its state after it was sent back and the manager started again on the same database', async () => {
    const db = openStore(':memory:');
    dbs.push(db);
    const clock = counterClock();
    const blobs = new FakeBlobReader();
    const first = open(db, blobs, clock);
    const unit = captureFixture({ seed: 'threads', policyHash: NO_CHECK.hash });
    blobs.putAt(unit.files[0]!.newBlob!, SOURCE);
    await first.manager.submit(unit);
    const waiting = await until(first, unit.id, 'the changeset to wait for the user');

    const inside = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: { level: 'line', file: 0, side: 'new', startLine: 2, endLine: 2 }, body: 'Why this name?' }, UI);
    const outside = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: { level: 'line', file: 0, side: 'new', startLine: 5, endLine: 5 }, body: 'Make this a constant' }, UI);
    const onFile = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: { level: 'file', file: 0 }, body: 'Split the file' }, UI);
    const whole = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: { level: 'changeset' }, body: 'Update the docs too' }, UI);
    const done = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: { level: 'changeset' }, body: 'Looks fine' }, UI);
    if (!('id' in inside && 'id' in outside && 'id' in onFile && 'id' in whole && 'id' in done)) throw new Error('expected threads');
    await first.manager.thread({ action: 'resolve', threadId: done.id }, UI);
    expect(outside.snapshot, 'the thread outside the hunks has the symbol that the rule found in the text').toMatchObject({ symbol: { name: 'outer', kind: 'function', line: 3, how: 'lexical' }, hunkHeader: null });

    await first.manager.sendBack({ changesetId: unit.id, expectedHash: waiting.contentHash, message: 'please look' }, UI);
    first.manager.reportOutcome({ summary: 'did it', confidence: 'high', testsRun: [], unverified: [], replies: [{ thread: inside.id, state: 'question', text: 'Which name do you prefer?' }] }, WORKER);
    const replied = await first.manager.thread({ action: 'reply', threadId: inside.id, body: 'The shorter one' }, UI);
    if (!('id' in replied)) throw new Error('expected a thread');
    const decision = first.store.decisions(unit.id).at(-1)!;
    const before = read(first, unit.id);
    expect(before.map((thread) => thread.state).sort(), 'four threads open (sent), one resolved, before the restart').toEqual(['open', 'open', 'open', 'open', 'resolved']);
    await first.stop();
    rigs = rigs.filter((rig) => rig !== first);

    const second = open(db, new FakeBlobReader(), clock);
    const after = read(second, unit.id);
    expect(after, 'the threads of the changeset are the same records: anchors, snapshots, states, messages and times').toEqual(before);
    const reopened = after.find((thread) => thread.id === outside.id)!;
    expect([reopened.state, reopened.anchorState, reopened.snapshot], 'the thread that was sent back is open with its snapshot unchanged').toEqual(['open', 'current', outside.snapshot]);
    expect(reopened.messages.map((message) => [message.author, message.state, message.sentIn]), 'its message was sent in the decision of the send-back').toEqual([['user', 'sent', decision.id]]);
    const asked = after.find((thread) => thread.id === inside.id)!;
    expect(asked.messages.map((message) => [message.author, message.state, message.replyState, message.body]), 'the agent reply and the draft after it come back in order').toEqual([
      ['user', 'sent', null, 'Why this name?'],
      ['agent', 'received', 'question', 'Which name do you prefer?'],
      ['user', 'draft', null, 'The shorter one'],
    ]);
    expect([asked.createdAt, asked.updatedAt], 'the times are those the manager returned, not read back through the store alone').toEqual([inside.createdAt, replied.updatedAt]);
    expect(asked.messages.map((message) => message.createdAt), 'and so are the times of the messages').toEqual(replied.messages.map((message) => message.createdAt));
    expect(after.find((thread) => thread.id === done.id)?.state, 'a resolved thread stays resolved').toBe('resolved');
    expect(after.find((thread) => thread.id === onFile.id)?.snapshot, 'a file thread keeps its no-context snapshot').toEqual({ version: 1, context: 'none' });
    expect(second.manager.get({ changesetId: unit.id, hunks: false }, UI).threads, 'the detail the user reads holds them as well').toEqual(before);
    expect(second.manager.get({ changesetId: unit.id, hunks: false }, WORKER).threads, 'a session still reads none').toEqual([]);
  });

  it('shows a thread that a later changeset moved and a thread it made outdated, with their anchor states, after the manager started again', async () => {
    const db = openStore(':memory:');
    dbs.push(db);
    const clock = counterClock();
    const blobs = new FakeBlobReader();
    const first = open(db, blobs, clock);
    const unit = captureFixture({ seed: 'carry-a', policyHash: NO_CHECK.hash, files: [{ path: 'src/a.ts', hunks: [' keep\n+new line'] }, { path: 'src/b.ts', hunks: [' stay\n+other line'] }] });
    blobs.putAt(unit.files[0]!.newBlob!, 'keep\nnew line');
    blobs.putAt(unit.files[1]!.newBlob!, 'stay\nother line');
    await first.manager.submit(unit);
    await until(first, unit.id, 'the first changeset to wait for the user');
    const line = (file: number) => ({ level: 'line' as const, file, side: 'new' as const, startLine: 2, endLine: 2 });
    const kept = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: line(0), body: 'Name this better' }, UI);
    const lost = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: line(1), body: 'Is this needed?' }, UI);
    if (!('id' in kept && 'id' in lost)) throw new Error('expected threads');

    const next = captureFixture({ seed: 'carry-b', policyHash: NO_CHECK.hash, files: [{ path: 'src/a.ts', hunks: [' keep\n+inserted\n+added more\n+new line'] }, { path: 'src/b.ts', hunks: [' stay\n+changed'] }] });
    blobs.putAt(next.files[0]!.newBlob!, 'keep\ninserted\nadded more\nnew line');
    blobs.putAt(next.files[1]!.newBlob!, 'stay\nchanged');
    await first.manager.submit(next);
    await until(first, next.id, 'the second changeset to wait for the user');
    const before = read(first, next.id);
    expect(before.map((thread) => [thread.id, thread.anchorState]).sort(), 'the carried threads are moved and outdated before the restart').toEqual([[kept.id, 'moved'], [lost.id, 'outdated']].sort());
    await first.stop();
    rigs = rigs.filter((rig) => rig !== first);

    const second = open(db, new FakeBlobReader(), clock);
    const after = read(second, next.id);
    expect(after, 'the carried threads come back as the same records').toEqual(before);
    const moved = after.find((thread) => thread.id === kept.id)!;
    expect([moved.anchorState, moved.anchoredIn, moved.anchor.level === 'line' && moved.anchor.startLine], 'the moved thread is anchored in the new changeset at the new line').toEqual(['moved', next.id, 4]);
    expect(moved.previousSnapshot, 'the earlier place of the moved thread is kept').toMatchObject({ startLine: 2 });
    expect([after.find((thread) => thread.id === lost.id)?.anchorState, read(second, unit.id)], 'the outdated thread is listed in the new changeset only').toEqual(['outdated', []]);
  });

  it('keeps the drafts of a thread that was never sent, and sends them with the first send-back after the restart', async () => {
    const db = openStore(':memory:');
    dbs.push(db);
    const clock = counterClock();
    const blobs = new FakeBlobReader();
    const first = open(db, blobs, clock);
    const unit = captureFixture({ seed: 'drafts', policyHash: NO_CHECK.hash });
    await first.manager.submit(unit);
    const waiting = await until(first, unit.id, 'the changeset to wait for the user');
    const made = await first.manager.thread({ action: 'create', changesetId: unit.id, anchor: { level: 'line', file: 0, side: 'new', startLine: 2, endLine: 2 }, body: 'A draft before the quit' }, UI);
    if (!('id' in made)) throw new Error('expected a thread');
    await first.stop();
    rigs = rigs.filter((rig) => rig !== first);

    const second = open(db, blobs, clock);
    const [draft] = read(second, unit.id);
    expect([draft?.id, draft?.state, draft?.messages.map((message) => message.state)], 'the thread is still a draft with a draft message').toEqual([made.id, 'draft', ['draft']]);
    await second.manager.sendBack({ changesetId: unit.id, expectedHash: waiting.contentHash }, UI);
    expect(second.sendBack.sent.at(-1)?.message, 'the send-back after the restart carries the draft with its context').toContain('A draft before the quit');
    expect(read(second, unit.id)[0]?.state, 'the thread is open after that send-back').toBe('open');
  });
});
