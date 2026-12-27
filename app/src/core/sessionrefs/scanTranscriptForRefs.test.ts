import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, utimesSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTrees } from '../fixtures/tempTrees';
import { REFS_PER_SESSION } from '../import/types';
import { openStore, type Database } from '../store/Store';
import { SqliteSessionRefsStore } from './SqliteSessionRefsStore';
import { scanTranscriptForRefs } from './scanTranscriptForRefs';

let db: Database;
let store: SqliteSessionRefsStore;
let dir: string;
let path: string;
const user = (content: unknown) => JSON.stringify({ type: 'user', message: { content } }) + '\n';
const ticket = 'TEST-' + 16;
const pr = 'example/repo#2';
const run = (extra = {}) => scanTranscriptForRefs({ sessionId: 's', path, store, ...extra });
beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'ref-scan-'));
  path = join(dir, 'input');
  db = openStore(join(dir, 'profile.db'));
  store = new SqliteSessionRefsStore(db);
});
afterEach(() => {
  try {
    db.close();
  } finally {
    removeTrees(dir);
  }
});

it('resumes at the saved newline, rereads shortened and renamed paths, and retains suppression', async () => {
  const text = user(ticket);
  writeFileSync(path, text + user(pr).slice(0, 5));
  await run();
  expect(store.offsetOf('s')?.offset).toBe(Buffer.byteLength(text));
  store.remove('s', ticket, 'mentioned');
  appendFileSync(path, user(pr).slice(5));
  await run();
  expect(store.find({ ref: pr })).toEqual(['s']);
  writeFileSync(path, user(ticket + ' AB-' + 9));
  await run();
  expect(store.find({ ref: 'AB-' + 9 })).toEqual(['s']);
  expect(store.find({ ref: ticket })).toEqual([]);
  path = join(dir, 'changed');
  writeFileSync(path, user('CD-' + 4) + user('padding'.repeat(100)));
  await run();
  expect(store.find({ ref: 'CD-' + 4 })).toEqual(['s']);
});

it('yields between bounded reads and resumes Jira and first-prompt evidence after reopening', async () => {
  const use = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-a', name: 'createJiraIssue', input: {} }] } }) + '\n';
  const head = user('first') + use;
  writeFileSync(path, head + ' '.repeat(1048576 - Buffer.byteLength(head) - 1) + '\n' +
    user([{ type: 'tool_result', tool_use_id: 'tool-a', content: { key: ticket } }]) + user('Review ' + pr));
  const stop = new AbortController();
  const pause = vi.fn(async () => stop.abort());
  expect((await run({ signal: stop.signal, yield: pause, taskStart: true })).status).toBe('aborted');
  expect(pause).toHaveBeenCalledOnce();
  expect(store.offsetOf('s')?.offset).toBe(1048576);
  db.close();
  db = openStore(join(dir, 'profile.db'));
  store = new SqliteSessionRefsStore(db);
  await run({ taskStart: true });
  expect(store.find({ ref: ticket, relation: 'created' })).toEqual(['s']);
  expect(store.find({ ref: pr, relation: 'review' })).toEqual(['s']);
});

it('correlates PR creation on either side of a saved offset', async () => {
  const call = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'gh pr create' } }] } }) + '\n';
  const link = JSON.stringify({ type: 'pr-link', prRepository: 'example/repo', prNumber: 2 }) + '\n';
  for (const [id, first, second] of [['forward', call, link], ['reverse', link, call]] as const) {
    writeFileSync(path, first);
    await run({ sessionId: id });
    appendFileSync(path, second);
    await run({ sessionId: id });
    expect(store.labelsOf(id)).toContainEqual(expect.objectContaining({ refKey: pr, relation: 'created', addedBy: 'pr_link' }));
  }
});

it('reads past oversized records without treating a suffix as a prompt', async () => {
  writeFileSync(path, 'x'.repeat(2097152) + user('BAD-' + 2) + user(ticket));
  const pause = vi.fn(async () => {});
  await run({ yield: pause });
  expect(pause.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(store.labelsOf('s').map(l => l.refKey)).toEqual([ticket]);
});

it('reports missing and linked files without creating a cursor', async () => {
  expect((await run()).status).toBe('missing');
  symlinkSync(join(dir, 'absent'), path);
  expect((await run()).status).toBe('linked');
  expect(store.offsetOf('s')).toBeUndefined();
});

it('keeps accepting stronger evidence for an indexed row after later rows fill a slice', async () => {
  writeFileSync(path, user('start') + JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: pr }] } }) + '\n');
  await run();
  appendFileSync(path, Array.from({ length: 205 }, (_, i) => user('OTHER-' + i)).join('') + user(pr));
  await run();
  expect(store.labelsOf('s').find(label => label.refKey === pr)).toMatchObject({ inUserMessage: true });
});

it.each(['', '\uFEFF'])('keeps a valid record exactly at the byte cap across two slices with prefix %j', async prefix => {
  const empty = user('');
  const text = 'x'.repeat(1048576 - Buffer.byteLength(empty) - ticket.length) + ' ' + ticket;
  writeFileSync(path, prefix + user(text));
  await run();
  expect(store.find({ ref: ticket })).toEqual(['s']);
});

it('resolves a link against later slices before publishing its fallback relation', async () => {
  const link = JSON.stringify({ type: 'pr-link', prRepository: 'example/repo', prNumber: 2 }) + '\n';
  const create = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'create_pull_request', input: {} }] } }) + '\n';
  writeFileSync(path, link + ' '.repeat(1048575 - link.length) + '\n' + create);
  await run();
  expect(store.labelsOf('s').map(row => row.relation)).toEqual(['created']);
});

const createPr = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'gh pr create' } }] } }) + '\n';
const prLink = JSON.stringify({ type: 'pr-link', prRepository: 'example/repo', prNumber: 2 }) + '\n';

it('produces the same PR labels at every polling boundary', async () => {
  for (const text of [user('unrelated'), user(pr)]) {
    for (const lines of [[prLink, text, createPr], [createPr, text, prLink]]) {
      for (const cuts of [[], [1], [2], [1, 2]]) {
        store.deleteSession('s');
        writeFileSync(path, '');
        for (const [index, line] of lines.entries()) {
          appendFileSync(path, line);
          if (cuts.includes(index + 1)) await run();
        }
        await run();
        const expected = text === user(pr) ? ['created', 'mentioned'] : ['created'];
        expect(store.labelsOf('s').map(row => row.relation).sort(), 'relations agree across polls').toEqual(expected);
        if (text === user(pr)) expect(store.labelsOf('s').find(row => row.relation === 'mentioned'), 'user text supports its own mention')
          .toMatchObject({ addedBy: 'scan', inUserMessage: true });
      }
    }
  }
});

it('keeps a removed or edited provisional mention when creation is confirmed', async () => {
  for (const edit of ['remove', 'set'] as const) {
    writeFileSync(path, prLink);
    await run({ sessionId: edit });
    if (edit === 'remove') store.remove(edit, pr, 'mentioned');
    else store.set(edit, store.labelsOf(edit)[0]!);
    appendFileSync(path, createPr);
    await run({ sessionId: edit });
    expect(store.labelsOf(edit).find(row => row.relation === 'mentioned'), 'preserves the explicit edit')
      .toMatchObject(edit === 'remove' ? { suppressed: true } : { addedBy: 'user' });
  }
});

it.each(['same size', 'shorter', 'same tail on a new inode'])('replaces stale scan labels for a %s transcript', async mode => {
  const next = 'TEST-' + 17;
  const tail = user('x'.repeat(300));
  writeFileSync(path, user(ticket) + tail);
  await run();
  const old = store.labelsOf('s')[0]!;
  for (const addedBy of ['agent', 'pr_link', 'user'] as const) store.upsert('s', [{ ...old, refKey: addedBy + '/repo#1', refKind: 'pr', addedBy }]);
  store.upsert('s', [{ ...old, refKey: pr, refKind: 'pr' }]);
  store.remove('s', pr, 'mentioned');
  const target = mode === 'same tail on a new inode' ? path + '-replacement' : path;
  writeFileSync(target, mode === 'shorter' ? user(next) : mode === 'same size' ? user(next) + tail.replace(/x/g, 'y') : user(next) + tail);
  utimesSync(target, 1000, 1000);
  if (target !== path) renameSync(target, path);
  await run();
  expect(store.find({ ref: ticket }), 'stale scan mention is removed').toEqual([]);
  expect(store.find({ ref: next }), 'replacement is indexed').toEqual(['s']);
  expect(store.labelsOf('s').map(row => row.addedBy).sort(), 'explicit sources and suppressed row survive')
    .toEqual(['agent', 'pr_link', 'scan', 'scan', 'user']);
});

it('bounds persisted pending calls, refreshes repeated ids and retires skipped results', async () => {
  const use = (id: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'createJiraIssue', id, input: {} }] } }) + '\n';
  const id = (n: number) => 'call-' + n + 'é'.repeat(175);
  writeFileSync(path, '');
  for (const [start, end] of [[0, 250], [250, 500], [500, 1000]] as const) {
    appendFileSync(path, Array.from({ length: end - start }, (_, i) => use(id(i + start))).join(''));
    await run();
    const pending = store.offsetOf('s')!.evidence!.jiraTools;
    expect(pending.length, 'pending call count is bounded').toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(JSON.stringify(pending)), 'pending call bytes are bounded').toBeLessThanOrEqual(16384);
    expect(pending.at(-1)?.[0], 'newest call is kept').toBe(id(end - 1));
  }
  appendFileSync(path, use(id(999)) + user([{ type: 'tool_result', tool_use_id: id(999), content: 'x'.repeat(1048576) }]));
  await run();
  expect(store.offsetOf('s')!.evidence!.jiraTools.map(([key]) => key), 'completed oversized result retires the repeated call').not.toContain(id(999));
  appendFileSync(path, user([{ type: 'tool_result', tool_use_id: id(999), content: { key: ticket } }]));
  await run();
  expect(store.labelsOf('s'), 'an orphan result supplies no plain Jira key').toEqual([]);
  store.deleteSession('s');
  expect(db.prepare('SELECT count(*) AS n FROM session_ref_evidence').get()?.n, 'session deletion removes evidence').toBe(0);
});

it('reports capacity when a corroborated creation exceeds the hard ceiling', async () => {
  store.upsert('s', Array.from({ length: 2 * REFS_PER_SESSION }, (_, n) => ({
    refKind: 'pr', refKey: 'owner/repo#' + n, relation: 'review', addedBy: 'user', suppressed: false, inUserMessage: false, firstSeenAt: 'today',
  })));
  writeFileSync(path, createPr + prLink);
  expect((await run()).status, 'scanner reports the rejected creation').toBe('capacity');
});

it('parses only the appended messages when the saved bytes match', async () => {
  const prior = user(ticket);
  writeFileSync(path, prior);
  await run();
  appendFileSync(path, user(pr));
  const parse = vi.spyOn(JSON, 'parse');
  try {
    await run();
    expect(parse.mock.calls.map(([text]) => text), 'the prior message is not decoded again').not.toContain(prior.trimEnd());
    expect(store.find({ ref: pr }), 'the appended message is indexed').toEqual(['s']);
  } finally { parse.mockRestore(); }
});

it('keeps independent agent evidence received between a PR link and confirmation', async () => {
  writeFileSync(path, prLink);
  await run();
  store.upsert('s', [{ ...store.labelsOf('s')[0]!, addedBy: 'agent' }]);
  appendFileSync(path, createPr);
  await run();
  expect(store.labelsOf('s').find(row => row.relation === 'mentioned'), 'the independent agent mention survives').toMatchObject({ addedBy: 'agent' });
});

it('retires only matching result ids when metadata follows an oversized body', async () => {
  const call = (id: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'createJiraIssue', id }] } }) + '\n';
  const content = 'x'.repeat(2 * 1048576) + JSON.stringify({ tool_use_id: 'keep' });
  writeFileSync(path, call('done') + call('keep') + user([{ content, tool_use_id: 'done', type: 'tool_result' }]));
  await run();
  expect(store.offsetOf('s')?.evidence?.jiraTools.map(([id]) => id), 'the other pending call survives').toEqual(['keep']);
});

it('evicts the oldest call by count and refreshes a repeated id', async () => {
  const call = (n: number) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'getJiraIssue', id: String(n) }] } }) + '\n';
  writeFileSync(path, Array.from({ length: 64 }, (_, n) => call(n)).join('') + call(0) + call(64));
  await run();
  const ids = store.offsetOf('s')?.evidence?.jiraTools.map(([id]) => id);
  expect(ids, 'only the oldest unrefreshed id is evicted').toEqual([...Array.from({ length: 62 }, (_, n) => String(n + 2)), '0', '64']);
});

it('recovers independent PR evidence from a checkpoint written before fingerprints', async () => {
  writeFileSync(path, user(pr) + prLink);
  await run();
  const prior = store.offsetOf('s')!;
  const { sawPrompt, sawPrCreate, links, jiraTools } = prior.evidence!;
  store.setOffset('s', { path, offset: prior.offset, mtimeMs: prior.mtimeMs, evidence: { sawPrompt, sawPrCreate, links, jiraTools } });
  appendFileSync(path, createPr);
  await run();
  expect(store.labelsOf('s').find(row => row.relation === 'mentioned'), 'the older checkpoint retains the user-authored mention')
    .toMatchObject({ addedBy: 'scan', inUserMessage: true });
});

it('commits replacement labels and their checkpoint together', async () => {
  writeFileSync(path, user(ticket));
  await run();
  const prior = store.offsetOf('s');
  writeFileSync(path, user(pr));
  db.exec("CREATE TRIGGER refuse_checkpoint BEFORE UPDATE ON session_ref_scan BEGIN SELECT RAISE(ABORT, 'checkpoint unavailable'); END");
  await expect(run(), 'the failed checkpoint is reported').rejects.toThrow('checkpoint unavailable');
  expect(store.offsetOf('s'), 'the original checkpoint is retained').toEqual(prior);
  expect(store.labelsOf('s').map(row => row.refKey), 'the original labels are retained').toEqual([ticket]);
  db.exec('DROP TRIGGER refuse_checkpoint');
  await run();
  expect(store.labelsOf('s').map(row => row.refKey), 'retry installs the replacement').toEqual([pr]);
});

it('retains a PR link after replacement and reconciles it with a later create call', async () => {
  writeFileSync(path, prLink + user(pr));
  await run();
  writeFileSync(path, '');
  await run();
  expect(store.labelsOf('s')).toMatchObject([{ refKey: pr, relation: 'mentioned', addedBy: 'pr_link', inUserMessage: false }]);
  appendFileSync(path, createPr);
  await run();
  expect(store.labelsOf('s')).toMatchObject([{ refKey: pr, relation: 'created', addedBy: 'pr_link' }]);
});


it('keeps a scan inside its supplied folder and preserves labels on an outside path', async () => {
  const anchor = join(dir, 'allowed');
  const sibling = join(dir, 'allowed-sibling');
  mkdirSync(anchor);
  mkdirSync(sibling);
  const inside = join(anchor, 'session.jsonl');
  const outside = join(sibling, 'session.jsonl');
  writeFileSync(inside, user(ticket));
  writeFileSync(outside, user(pr));
  expect(await run({ path: inside, anchor }), 'the session transcript inside the folder is indexed').toEqual({ status: 'ok' });
  const checkpoint = store.offsetOf('s');
  expect(await run({ path: outside, anchor }), 'a shared path prefix is not containment').toEqual({ status: 'unreadable' });
  symlinkSync(sibling, join(anchor, 'alias'));
  expect(await run({ path: join(anchor, 'alias', 'session.jsonl'), anchor }), 'a directory link cannot import outside text').toEqual({ status: 'linked' });
  expect(store.labelsOf('s').map(row => row.refKey), 'outside text supplies no references or user evidence').toEqual([ticket]);
  expect(store.offsetOf('s'), 'a refused scan preserves the accepted checkpoint').toEqual(checkpoint);
});
