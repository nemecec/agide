import { expect, it } from 'vitest';
import { suggestionPreview } from './preview';
import type { AssistantHandle } from '../assistant/types';
const handle: Pick<AssistantHandle, 'present' | 'folderPath' | 'takesFolder'> = { present: () => ({ caller: { kind: 'mcp', toolSet: 'assistant', sessionId: 's', folderId: 'f' }, mode: 'default' }), folderPath: () => 'Top level', takesFolder: () => true };
it('keeps reader words in quotes for each plan', () => {
  const marker = ['reader', 'title', 'marker'].join('-');
  for (const payload of [ { newFolderTitle: marker }, { newFolderTitle: marker, launch: { source: 'sample/repo#1' }, taskTitle: marker }, { launch: { source: 'sample/repo#1' }, taskTitle: marker } ]) {
    const preview = suggestionPreview({ runId: 'r', readFrom: 'pull-request', parentId: 'parent', ...payload }, handle);
    expect(preview, 'present assistant builds card').not.toBe('assistant_off');
    if (preview === 'assistant_off') throw new Error('Missing card');
    expect(JSON.stringify({ line: preview.line, facts: preview.facts }), 'reader words absent from app text').not.toContain(marker);
    expect(preview.quotes.every(quote => quote.label.startsWith('Suggested by a reader from the pull request text:')), 'quotes name the reader source').toBe(true);
    expect(preview.quotes.map(quote => quote.text), 'reader words shown only as quotes').toContain(marker);
  }
});
