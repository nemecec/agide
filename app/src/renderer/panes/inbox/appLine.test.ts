import { expect, it } from 'vitest';
import { appLineOf, isLaunch, lengthNote } from './appLine';
const line = { facts: [{ label: 'Folder', value: 'Plan' }], quotes: [{ label: 'Prompt', text: 'Work' }] };
const item = { origin: 'hook:PermissionRequest', textAuthor: 'app' as const, payload: { appLine: line } };
it('accepts only complete app facts of a hook request', () => {
  expect(appLineOf(item), 'facts and quotes').toEqual(line);
  for (const bad of [{ ...item, textAuthor: 'agent' as const }, { ...item, origin: 'other' }, ...[null, 'x', {}, { appLine: null }, { appLine: { facts: {}, quotes: [] } }, { appLine: { facts: [{ label: 'x' }], quotes: [] } }, { appLine: { facts: [], quotes: [{ label: 'x', text: 1 }] } }].map(payload => ({ ...item, payload }))]) expect(appLineOf(bad), 'invalid app line').toBeUndefined();
  expect(isLaunch(item), 'line identifies launch').toBe(true);
  expect(isLaunch({ ...item, payload: { classId: 'assistant.launch' } }), 'class identifies unreadable launch').toBe(true);
  expect(isLaunch({ ...item, origin: 'other' }), 'other origin').toBe(false);
});
it('announces the length of every quote', () => {
  expect(lengthNote('a'.repeat(1000)), '1000 units').toContain('1,000 characters');
  expect(lengthNote('a'), 'singular character').toBe('This text has 1 character. Scroll in the block to read all of it.');
  expect(lengthNote(''), 'empty quote').toContain('0 characters');
  expect(lengthNote('short'), 'short quote').toContain('5 characters');
  expect(lengthNote('a'.repeat(1001)), '1001 units').toContain('1,001 characters');
  expect(lengthNote(Array(12).fill('a').join('\n')), '12 lines').toContain('23 characters');
  expect(lengthNote(Array(13).fill('a').join('\n')), '13 lines').toContain('Scroll in the block');
});
