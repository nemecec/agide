import { expect, it } from 'vitest';
import { buildHandover } from './handover';
import { ASSISTANT_INSTRUCTIONS } from './instructions';
it('puts instructions before the folder and trusted preferences', () => {
  const text = buildHandover({ folderId: 'assistant-folder', preferences: { revision: 7, text: 'My preferences', truncated: false, changedOutside: false } });
  expect(text.startsWith(ASSISTANT_INSTRUCTIONS), 'instructions first').toBe(true);
  expect(text.indexOf('Assistant folder: assistant-folder'), 'folder before preferences').toBeLessThan(text.indexOf('Preferences revision: 7'));
  expect(text, 'trusted text').toContain('My preferences');
  expect(text, 'no outside warning').not.toContain('The note has changes the user has not confirmed.');
});
it('explains empty, cut and unconfirmed preferences', () => {
  const text = buildHandover({ folderId: 'folder', preferences: { revision: 0, text: '', truncated: true, changedOutside: true } });
  for (const phrase of ['trusted preferences are empty', 'cut at the character limit', 'not confirmed']) expect(text, phrase).toContain(phrase);
});
