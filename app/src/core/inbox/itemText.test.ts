import { expect, it } from 'vitest';
import { cardRevision } from './itemText';
import type { AppLine } from './types';
it('names exactly the displayed line, ordered facts and quotes', () => {
  const line: AppLine = { line: 'Start work', facts: [{ label: 'Repository', value: 'sample' }, { label: 'Mode', value: 'auto' }], quotes: [{ label: 'Assistant', text: 'Write tests' }] };
  const revision = cardRevision(line);
  expect(revision, 'whole lowercase hash').toMatch(/^[0-9a-f]{64}$/);
  expect(cardRevision(JSON.parse(JSON.stringify(line))), 'equal card rebuilt').toBe(revision);
  expect(cardRevision({ ...line, extra: true } as AppLine), 'unshown keys ignored').toBe(revision);
  for (const changed of [{ ...line, line: 'Other' }, { ...line, facts: [{ label: 'Other', value: 'sample' }, line.facts[1]!] }, { ...line, facts: [{ label: 'Repository', value: 'other' }, line.facts[1]!] }, { ...line, quotes: [{ label: 'Other', text: 'Write tests' }] }, { ...line, quotes: [{ label: 'Assistant', text: 'Other' }] }, { ...line, facts: [...line.facts].reverse() }, { ...line, facts: [{ label: 'Repository sample', value: '' }, line.facts[1]!] }, { ...line, facts: line.facts.slice(1), quotes: [...line.quotes, { label: 'Repository', text: 'sample' }] }]) expect(cardRevision(changed), 'different displayed card').not.toBe(revision);
});
