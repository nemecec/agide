import { expect, it } from 'vitest';
import { answerSchemas, questionText } from './questions';
it('bounds every list and documents each question', () => {
  expect(answerSchemas.locate.safeParse({ nodeIds: Array(6).fill('id'), confidence: 'low' }).success, 'locate list cap').toBe(false);
  expect(answerSchemas.page_refs.safeParse({ refs: Array(11).fill('AB-1') }).success, 'references list cap').toBe(false);
  expect(answerSchemas.page_refs.safeParse({ refs: ['x'.repeat(301)] }).success, 'reference length cap').toBe(false);
  expect(answerSchemas.session_state.safeParse({ state: 'working', next: 'none', confidence: 'high', title: 'extra' }).success, 'session object strict').toBe(false);
  for (const text of Object.values(questionText)) expect(text, 'question describes result fields').toContain('Fields:');
});
