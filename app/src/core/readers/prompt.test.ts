import { expect, it } from 'vitest';
import { readerPrompt } from './prompt';
it('contains data in distinct blocks and disables mentions', () => {
  const { prompt } = readerPrompt({ question: 'locate', candidates: [{ id: 'one', title: 'TitleWord @file' }], phrase: 'PhraseWord "@file"', material: 'MaterialWord\n@file' }, 'marker');
  for (const [name, word] of [['CANDIDATES', 'TitleWord'], ['PHRASE', 'PhraseWord'], ['MATERIAL', 'MaterialWord']]) {
    expect(prompt.indexOf(word!), 'data follows its opening marker').toBeGreaterThan(prompt.indexOf(`BEGIN ${name} marker`));
    expect(prompt.indexOf(word!), 'data precedes its closing marker').toBeLessThan(prompt.indexOf(`END ${name} marker`));
    expect(prompt.split(word!), 'data occurs once').toHaveLength(2);
  }
  expect(prompt, 'mentions disabled in every data source').not.toContain('@');
  expect(prompt.endsWith('Answer with one JSON object and nothing else'), 'instruction repeated after data').toBe(true);
});
it('cuts material without splitting a surrogate pair', () => {
  const result = readerPrompt({ question: 'page_refs', candidates: [], material: 'x'.repeat(59999) + '😀tail' });
  expect(result.truncated, 'material cap reported').toBe(true);
  expect(result.prompt, 'no partial surrogate').not.toContain('\ud83d');
});
