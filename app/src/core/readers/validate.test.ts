import { expect, it } from 'vitest';
import { validateAnswer } from './validate';
import { readerLine } from './readerLine';
const triage = { work: 'fix', urgency: 'normal', placement: 'one', newFolderTitle: null, taskTitle: null, launch: 'task', confidence: 'high' };
it('checks strict objects and candidate membership', () => {
  for (const text of ['null', '[]', '{}', '```json\n{}\n```', 'Here: {}', '{}{}', JSON.stringify({ ...triage, extra: true }), JSON.stringify({ ...triage, placement: 'other' }), JSON.stringify({ ...triage, taskTitle: 'x'.repeat(61) }), JSON.stringify({ ...triage, work: 'evil' })]) expect(validateAnswer('triage', text, ['one']), 'invalid answer refused').toEqual({ ok: false, code: 'bad_output' });
  expect(validateAnswer('triage', JSON.stringify({ ...triage, taskTitle: '😀'.repeat(60) }), ['one']).ok, 'code point title limit').toBe(true);
  expect(validateAnswer('triage', JSON.stringify({ ...triage, taskTitle: ' \n ' }), ['one']), 'empty title normalized').toMatchObject({ answer: { taskTitle: null } });
  expect(readerLine('a\u200bb'), 'hidden text escaped').toBe('a\\u{200B}b');
});
it('rebuilds references and deduplicates ids', () => {
  expect(validateAnswer('page_refs', JSON.stringify({ refs: ['https://github.com/acme/repo/pull/001#reader-words', 'acme/repo#1', 'https://reader-words.atlassian.net/browse/AB-2'] }), []), 'references contain parsed parts only').toEqual({ ok: true, answer: { question: 'page_refs', refs: ['acme/repo#1', 'AB-2'] } });
  expect(validateAnswer('page_refs', '{"refs":["do something"]}', []), 'prompt reference refused').toMatchObject({ ok: false });
  expect(validateAnswer('locate', '{"nodeIds":["one","one"],"confidence":"low"}', ['one']), 'duplicate ids collapse').toMatchObject({ answer: { nodeIds: ['one'] } });
  expect(validateAnswer('locate', '{"nodeIds":["other"],"confidence":"low"}', ['one']), 'unknown locate id refused').toMatchObject({ ok: false });
});
