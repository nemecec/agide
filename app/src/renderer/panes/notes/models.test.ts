import { describe, expect, it } from 'vitest';
import type { NoteProposal, RebaseResult } from '../../../core/notes/types';
import { outlineOf, parseBounded, parseMarkdown, PREVIEW_MAX_CHARS, textOf } from './markdownTree';
import { AGENT_WRITES_CHOICES, observationSwitch, taskTitleAt } from './noteActions';
import { changeText, idsOf, listedProposals, markOf, STALE_SHOWN, summaryOf } from './proposalModel';
import { unwrap, unwrapList } from './commandCall';
import { makeNote, makeProposal } from './noteFake.setup';

describe('outlineOf', () => {
  it('lists the headings of the parsed text with their depth and line, without headings in code', () => {
    const text = '# One\n\n```\n# not a heading\n```\n\ntext\n\n## Two *em*\n\nSetext\n======';
    expect(outlineOf(text), 'ATX and setext headings, inline formatting dropped').toEqual([
      { depth: 1, text: 'One', line: 1 },
      { depth: 2, text: 'Two em', line: 9 },
      { depth: 1, text: 'Setext', line: 11 },
    ]);
  });

  it('lists nothing for a text above the bound and lists the headings of a text at the bound', () => {
    expect(outlineOf(`# x\n${'a'.repeat(PREVIEW_MAX_CHARS)}`), 'above the bound').toEqual([]);
    expect(outlineOf(`# x\n${'a'.repeat(PREVIEW_MAX_CHARS - 4)}`), 'at the bound').toEqual([{ depth: 1, text: 'x', line: 1 }]);
  });
});

describe('parseBounded and the parse of the last text', () => {
  it('does not parse a text above the bound', () => {
    expect(parseBounded('a'.repeat(PREVIEW_MAX_CHARS + 1)), 'no tree for a long text').toBeUndefined();
    expect(parseBounded('# a')?.type, 'a tree for a short text').toBe('root');
  });

  it('gives the tree of the last parse again for the same text, so that the rendered view and the outline parse once', () => {
    const first = parseMarkdown('# one\n\ntext');
    expect(parseMarkdown('# one\n\ntext'), 'the same text, the same tree').toBe(first);
    expect(parseMarkdown('# two'), 'another text, another tree').not.toBe(first);
  });
});

describe('textOf', () => {
  it('gives the text of a node without its formatting, an image as its alt text', () => {
    const tree = parseMarkdown('a *b* `c` ![d](u)');
    expect(textOf(tree), 'plain words').toBe('a b c d');
  });
});

describe('taskTitleAt', () => {
  it('takes the text of an unchecked item line and refuses every other line', () => {
    const text = '- [ ] open one\n- [x] done\n* [ ] star\n1. [ ] numbered\nplain\n- [ ] linked [t](agide:task/t1)\n- [ ]   ';
    expect(taskTitleAt(text, 1), 'a dash item').toBe('open one');
    expect(taskTitleAt(text, 2), 'a checked item').toBeUndefined();
    expect(taskTitleAt(text, 3), 'a star item').toBe('star');
    expect(taskTitleAt(text, 4), 'a numbered item').toBe('numbered');
    expect(taskTitleAt(text, 5), 'a plain line').toBeUndefined();
    expect(taskTitleAt(text, 6), 'an item that has a task already').toBeUndefined();
    expect(taskTitleAt(text, 7), 'an item without text').toBeUndefined();
    expect(taskTitleAt(text, 99), 'a line past the end').toBeUndefined();
  });
});

describe('observationSwitch', () => {
  it('says what the eye does for each state', () => {
    expect(observationSwitch(makeNote({ observe: 'on-demand' })), 'on').toMatchObject({ next: 'off', on: true });
    expect(observationSwitch(makeNote({ observe: 'off' })), 'off').toMatchObject({ next: 'on-demand', on: false });
  });

  it('offers the three agent writes, the default first', () => {
    expect(AGENT_WRITES_CHOICES.map((choice) => choice.mode), 'the order of the menu').toEqual(['review', 'apply', 'none']);
  });
});

describe('proposal model', () => {
  const at = (n: number): string => `2026-12-01T10:0${String(n)}:00.000Z`;

  it('lists the pending proposals in order and then only the newest stale ones', () => {
    const proposals: NoteProposal[] = [
      makeProposal({ id: 'p1', state: 'pending' }),
      makeProposal({ id: 'a', state: 'accepted' }),
      makeProposal({ id: 'p2', state: 'pending' }),
      ...Array.from({ length: STALE_SHOWN + 2 }, (_, index) => makeProposal({ id: `s${String(index)}`, state: 'stale', createdAt: at(index) })),
      makeProposal({ id: 'r', state: 'rejected' }),
    ];
    const listed = listedProposals(proposals).map((proposal) => proposal.id);
    expect(listed.slice(0, 2), 'pending first, in order').toEqual(['p1', 'p2']);
    expect(listed.slice(2), 'the newest stale ones, newest first').toEqual(['s6', 's5', 's4', 's3', 's2']);
  });

  it('marks stale and unapplicable proposals out of date and rebased ones rebased', () => {
    const pending = makeProposal({ id: 'p', state: 'pending' });
    const ok = (rebased: boolean): RebaseResult => ({ ok: true, text: 'x', rebased });
    expect(markOf(pending, undefined), 'no result yet').toBeUndefined();
    expect(markOf(pending, ok(false)), 'applies as it is').toBeUndefined();
    expect(markOf(pending, ok(true)), 'applies to a newer revision').toBe('rebased');
    expect(markOf(pending, { ok: false, reason: 'ambiguous', change: 0 }), 'does not apply now').toBe('out-of-date');
    expect(markOf(makeProposal({ id: 's', state: 'stale' }), ok(false)), 'ended stale').toBe('out-of-date');
  });

  it('reads the change as a summary line and as text', () => {
    expect(summaryOf({ kind: 'append', text: 'x' }), 'append').toBe('Append at the end');
    expect(summaryOf({ kind: 'edit', baseRevision: 1, changes: [{ oldText: 'a', newText: 'b' }] }), 'one passage').toBe('Edit of one passage');
    expect(summaryOf({ kind: 'edit', baseRevision: 1, changes: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: '' }] }), 'two passages').toBe('Edit of 2 passages');
    expect(changeText({ kind: 'append', text: 'tail' }), 'the appended text').toBe('tail');
    expect(changeText({ kind: 'edit', baseRevision: 1, changes: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: '' }] }), 'the replacements').toBe('- a\n+ b\n\n- c\n+ ');
  });

  it('gives the ids a selection decides on: all pending in order, or the one pending proposal picked', () => {
    const proposals = [makeProposal({ id: 'p1' }), makeProposal({ id: 's', state: 'stale' }), makeProposal({ id: 'p2' })];
    expect(idsOf('all', proposals), 'all pending').toEqual(['p1', 'p2']);
    expect(idsOf('p2', proposals), 'one').toEqual(['p2']);
    expect(idsOf('s', proposals), 'a stale one decides nothing').toEqual([]);
    expect(idsOf('gone', proposals), 'an unknown id').toEqual([]);
  });
});

describe('unwrap', () => {
  it('reads a value bare or inside an object that names it, and a list from an array or an object', () => {
    expect(unwrap({ id: 'n' }, 'note'), 'a bare value').toEqual({ id: 'n' });
    expect(unwrap({ note: { id: 'n' } }, 'note'), 'a wrapped value').toEqual({ id: 'n' });
    expect(unwrap('text', 'note'), 'a string is not an object').toBeUndefined();
    expect(unwrapList<number>([1, 2], 'items'), 'an array').toEqual([1, 2]);
    expect(unwrapList<number>({ items: [3] }, 'items'), 'a wrapped list').toEqual([3]);
    expect(unwrapList<number>({ items: 'no' }, 'items'), 'a malformed list').toEqual([]);
    expect(unwrapList<number>(undefined, 'items'), 'nothing').toEqual([]);
  });
});
