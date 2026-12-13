import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LINE_CAP, MemorySessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { AGENT_TEXT_PREFIX } from '../../../core/session/agentText';
import { check, key, line, property, random, scratch, user } from './support';

property('reads a byte order mark only at the beginning of a transcript', async (seeds, signal) => {
  const path = join(scratch(), 'first.jsonl');
  for await (const seed of seeds) {
    const n = random(seed)(700) + 1;
    const store = new MemorySessionRefsStore();
    const scan = () => scanTranscriptForRefs({ sessionId: 'one', path, store, signal });
    for (const ref of [key(n), key(n + 1)]) {
      writeFileSync(path + '.new', '\uFEFF' + line(user(ref)) + '\uFEFF' + line(user(key(n + 2))));
      renameSync(path + '.new', path);
      await scan();
      check('first record after open or replacement', seed, store.labelsOf('one').map(row => row.refKey), [ref], () => ref);
    }
  }
}, [[348781670, 'Indexes the first user message after a byte order mark']]);

property('recognizes the user prompt following an oversized task record', async (seeds, signal) => {
  const path = join(scratch(), 'task.jsonl');
  const body = 'x'.repeat(LINE_CAP);
  for await (const seed of seeds) {
    const rand = random(seed);
    const ref = 'sample/repo#' + (rand(700) + 1);
    const variant = seed === 348781658 ? 0 : rand(6);
    const records = [
      user(body), { ...user(body), type: 'assistant' }, { ...user(body), isMeta: true },
      user([{ type: 'tool_result', content: body }]), user(AGENT_TEXT_PREFIX + body),
      { message: { content: [{ type: 'text', text: body }] }, type: 'user' },
    ];
    const store = new MemorySessionRefsStore();
    writeFileSync(path, line(records[variant]) + line(user('Review ' + ref)));
    await scanTranscriptForRefs({ sessionId: 'one', path, store, taskStart: true, signal });
    const wanted = variant === 0 || variant === 5 ? [['mentioned', true], ['review', false]] : [['mentioned', false]];
    check('authorship and review on the following record', seed, store.labelsOf('one').map(r => [r.relation, r.inUserMessage]),
      wanted, () => 'record variant ' + variant);
  }
}, [[348781658, 'Keeps the user review after an oversized composed prompt']]);

it('checks the project directory again before reading the next slice', async () => {
  const root = scratch();
  const project = join(root, 'projects', 'sample');
  mkdirSync(project, { recursive: true });
  const path = join(project, 'one.jsonl');
  writeFileSync(path, ' '.repeat(LINE_CAP - 1) + '\n' + line(user(key(1))));
  const store = new MemorySessionRefsStore();
  const result = await scanTranscriptForRefs({ anchor: root, sessionId: 'one', path, store, yield: async () => {
    renameSync(project, project + '-moved');
    symlinkSync(project + '-moved', project);
  } });
  expect(result.status).toBe('linked');
  expect(store.offsetOf('one')?.offset).toBe(LINE_CAP);
  expect(store.find({ ref: key(1) })).toEqual([]);
});


it('rejects a linked project when a file-only caller supplies no launch root', async () => {
  const root = scratch();
  const project = join(root, 'projects', 'sample');
  const actual = join(root, 'actual');
  mkdirSync(join(root, 'projects'));
  mkdirSync(actual);
  symlinkSync(actual, project);
  const path = join(project, 'one.jsonl');
  writeFileSync(path, line(user(key(1))));
  const store = new MemorySessionRefsStore();
  expect((await scanTranscriptForRefs({ sessionId: 'one', path, store })).status).toBe('linked');
  expect(store.hasScanned('one')).toBe(false);
});

it('checkpoints an oversized first prompt before task history becomes available', async () => {
  const path = join(scratch(), 'task.jsonl');
  const store = new MemorySessionRefsStore();
  writeFileSync(path, line(user('x'.repeat(LINE_CAP))));
  await scanTranscriptForRefs({ sessionId: 'one', path, store });
  appendFileSync(path, line(user('Review sample/repo#1')));
  await scanTranscriptForRefs({ sessionId: 'one', path, store, taskStart: true });
  expect(store.find({ relation: 'review' })).toEqual(['one']);
});
