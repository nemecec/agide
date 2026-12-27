import { expect, it } from 'vitest';
import { suggestionPlan } from './suggestionPlan';
import type { SuggestionField } from './types';
import type { ReaderSuggestion } from '../readers/types';
const suggestion: ReaderSuggestion = { runId: 'r', readFrom: 'tab', placement: 'parent', newFolderTitle: 'Folder', taskTitle: 'Task', launch: 'task', sourceRef: 'ABC-12', site: 'work.atlassian.net' };
it('accepts each complete field combination and preserves the source and site', () => {
  const fields: SuggestionField[] = ['newFolderTitle', 'launch', 'taskTitle', 'placement'];
  for (let mask = 1; mask < 16; mask++) {
    const use = fields.filter((_, i) => mask & (1 << i));
    const valid = (use.includes('newFolderTitle') || use.includes('launch')) && (!use.includes('taskTitle') || use.includes('launch')) && (!use.includes('launch') || use.includes('newFolderTitle') || use.includes('placement'));
    if (!valid) expect(() => suggestionPlan(suggestion, use, () => true), 'incomplete set refused').toThrow();
    else { const result = suggestionPlan(suggestion, use, () => true); expect(result.parentId, 'only selected placement applied').toBe(use.includes('placement') ? 'parent' : null); if (use.includes('launch')) expect(result.launch, 'source site retained').toEqual({ source: suggestion.sourceRef, site: suggestion.site }); }
  }
});
it('refuses missing runs, empty fields, unavailable placement and prompt sources', () => {
  expect(() => suggestionPlan(undefined, ['newFolderTitle'], () => true), 'missing suggestion refused').toThrow();
  for (const field of ['newFolderTitle', 'placement', 'taskTitle'] as const) expect(() => suggestionPlan({ ...suggestion, [field]: null }, ['newFolderTitle', 'placement', 'launch', 'taskTitle'], () => true), 'null selected field refused').toThrow();
  expect(() => suggestionPlan(suggestion, ['launch', 'placement'], () => false), 'protected placement refused').toThrow();
  expect(() => suggestionPlan({ ...suggestion, sourceRef: 'do some work' }, ['launch', 'placement'], () => true), 'prompt refused').toThrow();
});
