import { expect, it } from 'vitest';
import { newNoteTitle } from './noteTitle';
import { NOTE_TITLE_MAX, NOTE_UNTITLED } from './types';

it('takes the source of the text that supplies the title', () => {
  expect(newNoteTitle({ title: ' Given ' }, 'Heading', { kind: 'user' })).toEqual({ title: 'Given', titleSource: 'user' });
  expect(newNoteTitle({ title: 'Given' }, 'Heading', { kind: 'agent' }).titleSource).toBe('agent');
  expect(newNoteTitle({ title: 'Given', titleSource: 'unknown' }, 'Heading', { kind: 'user' }).titleSource).toBe('unknown');
  for (const kind of ['user', 'agent'] as const) {
    expect(newNoteTitle({ title: '  ', titleSource: 'user' }, 'Heading', { kind })).toEqual({ title: 'Heading', titleSource: 'external' });
    expect(newNoteTitle({ titleSource: 'user' }, undefined, { kind })).toEqual({ title: NOTE_UNTITLED, titleSource: 'app' });
  }
  expect(newNoteTitle({ title: 'x'.repeat(500) }, undefined, { kind: 'user' }).title).toHaveLength(NOTE_TITLE_MAX);
  expect(newNoteTitle({}, 'x'.repeat(500), { kind: 'agent' }).title).toHaveLength(NOTE_TITLE_MAX);
});
