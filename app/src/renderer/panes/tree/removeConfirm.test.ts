import { describe, expect, it } from 'vitest';
import type { TreeNode } from '../../../core/tree/types';
import { indexTree } from '../treeModel';
import { NAMED_NOTES, notesBelow, removalPrompt } from './removeConfirm';

const folder = (id: string, title: string, parentId: string | null = null): TreeNode => ({ kind: 'folder', id, parentId, title, titleSource: 'unknown', order: 0 });
const leaf = (id: string, title: string, parentId: string | null, surfaceType = 'note'): TreeNode => ({ kind: 'leaf', id, parentId, title, titleSource: 'unknown', order: 0, surfaceType, surfaceId: `s-${id}` });

describe('removalPrompt', () => {
  it('asks nothing for an empty folder and a leaf that is not a note', () => {
    const index = indexTree([folder('f', 'Empty'), leaf('t', 'Tab', null, 'browser-tab')]);
    expect(removalPrompt(index, 'f'), 'an empty folder').toBeUndefined();
    expect(removalPrompt(index, 't'), 'a browser tab').toBeUndefined();
    expect(removalPrompt(index, 'missing'), 'an unknown node').toBeUndefined();
  });

  it('asks as it always did for a folder that has children and no notes', () => {
    const index = indexTree([folder('f', 'Work'), leaf('t', 'Tab', 'f', 'browser-tab')]);
    expect(removalPrompt(index, 'f'), 'the old question').toBe('Delete "Work" and everything inside it?');
  });

  it('names a note that the user removes and says that it cannot be brought back', () => {
    const index = indexTree([folder('f', 'Work'), leaf('n', 'Plan', 'f')]);
    const prompt = removalPrompt(index, 'n') ?? '';
    expect(prompt, 'the note is named').toContain('"Plan"');
    expect(prompt, 'the text and the history go').toContain('Its text and history are deleted with it and cannot be brought back.');
  });

  it('names the notes in a folder, also in nested folders, and not the leaves that are no notes', () => {
    const index = indexTree([folder('f', 'Work'), leaf('n1', 'Plan', 'f'), folder('g', 'Inner', 'f'), leaf('n2', 'Ideas', 'g'), leaf('t', 'Tab', 'g', 'browser-tab')]);
    const prompt = removalPrompt(index, 'f') ?? '';
    expect(prompt, 'the folder and the notes').toBe('Delete "Work" and everything inside it? This deletes the notes "Plan", "Ideas". Their text and history are deleted with them and cannot be brought back.');
    expect(prompt, 'the tab is not named').not.toContain('Tab');
  });

  it('says "note" for one note and counts the rest after the first few', () => {
    const one = indexTree([folder('f', 'Work'), leaf('n', 'Plan', 'f')]);
    expect(removalPrompt(one, 'f'), 'one note').toContain('This deletes the note "Plan".');
    const many = indexTree([folder('f', 'Work'), ...Array.from({ length: NAMED_NOTES + 3 }, (_, index) => leaf(`n${String(index)}`, `Note ${String(index)}`, 'f'))]);
    const prompt = removalPrompt(many, 'f') ?? '';
    expect(prompt, 'the first ones are named').toContain(`"Note ${String(NAMED_NOTES - 1)}"`);
    expect(prompt, 'the later ones are counted').toContain(' and 3 more.');
    expect(prompt, 'a later one is not named').not.toContain(`"Note ${String(NAMED_NOTES)}"`);
  });

  it('shows control and bidirectional characters of a title as escapes', () => {
    const index = indexTree([folder('f', 'Work'), leaf('n', 'Plan‮', 'f')]);
    expect(removalPrompt(index, 'f'), 'the title is escaped').toContain('"Plan\\u{202E}"');
  });
});

describe('notesBelow', () => {
  it('lists the titles of the note leaves at and below a node in tree order', () => {
    const index = indexTree([folder('f', 'Work'), leaf('a', 'A', 'f'), folder('g', 'G', 'f'), leaf('b', 'B', 'g')]);
    expect(notesBelow(index, 'f'), 'both notes').toEqual(['A', 'B']);
    expect(notesBelow(index, 'a'), 'the note itself').toEqual(['A']);
    expect(notesBelow(index, 'g'), 'one folder').toEqual(['B']);
  });
});
