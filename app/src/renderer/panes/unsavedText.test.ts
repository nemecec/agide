import { beforeEach, describe, expect, it } from 'vitest';
import { createUnsavedTexts, type UnsavedTexts } from './unsavedText';

const KEY = 'a.txt';
let texts: UnsavedTexts<{ readonly text: string; readonly base: string }>;
beforeEach(() => {
  texts = createUnsavedTexts();
});

/** A pane on the document: `type` is an edit, `become` any other change of its state, such as a merge. */
const pane = () => {
  const holder: { open: boolean; saving?: boolean } = { open: true };
  const put = (typed: boolean) => (text?: string, base = 'base') => texts.put(KEY, holder, text === undefined ? undefined : { text, base }, typed);
  return { type: put(true), become: put(false), close: () => texts.close(KEY, holder), write: (saving: boolean) => void (holder.saving = saving) };
};
const kept = () => texts.of(KEY)?.text;

describe('the unsaved text of a document', () => {
  it('is the one that was typed last, also when a pane with an older text changes its state', () => {
    const [first, second] = [pane(), pane()];
    first.type('mine');
    second.type('mine');
    first.type('mine and more');
    second.become('mine');
    expect(kept(), 'the same older text').toBe('mine and more');
    second.become('mine\ntheirs');
    expect(kept(), 'the older text with a merged change').toBe('mine and more');
    first.become();
    expect(kept(), 'the text that is left').toBe('mine\ntheirs');
  });

  it('has the base of the pane where the user answered the conflict', () => {
    const [first, second] = [pane(), pane()];
    first.type('mine');
    second.type('mine');
    first.become('mine', 'theirs');
    expect(texts.of(KEY)).toEqual({ text: 'mine', base: 'theirs' });
  });

  it('ends with the newest text when a pane with an older one closed before', () => {
    const [first, second] = [pane(), pane()];
    second.type('mine');
    first.type('mine and more');
    second.close();
    first.type();
    expect(kept()).toBeUndefined();
  });

  it('ends with a save, also when the save of a pane that closed before fails after it', () => {
    const [first, second] = [pane(), pane()];
    first.type('mine');
    second.type('mine');
    second.close();
    first.type('mine and more');
    second.become('mine');
    texts.stored(KEY, 'mine and more');
    expect(kept()).toBeUndefined();
  });

  it('is the older one of another pane when the later typing is undone', () => {
    const [first, second] = [pane(), pane()];
    second.type('mine');
    texts.stored(KEY, 'mine');
    first.type('more');
    second.become('mine', 'theirs');
    expect(kept()).toBe('more');
    first.type();
    expect(kept()).toBe('mine');
  });

  it('comes back from a closed pane once the later text of another pane is stored', () => {
    const [first, second, third] = [pane(), pane(), pane()];
    first.type('mine');
    first.close();
    second.type('other');
    first.become('mine', 'theirs');
    expect(kept(), 'the later text goes first').toBe('other');
    second.become('other', 'theirs');
    first.become('mine merged', 'theirs');
    expect(kept(), 'a merge in the closed pane is no typing').toBe('other');
    texts.stored(KEY, 'other');
    expect(kept()).toBe('mine merged');
    third.type('mine merged');
    third.type();
    expect(kept(), 'the pane that took the text ends it').toBeUndefined();
  });

  it('ends for the pane where the user gave it up and stays for a closed pane that never showed there', () => {
    const [first, second] = [pane(), pane()];
    first.type('mine');
    first.close();
    second.type('other');
    texts.giveUp(KEY);
    expect(kept()).toBe('mine');
    texts.giveUp(KEY);
    expect(kept(), 'given up before the pane has read the file').toBeUndefined();
  });

  it.each([
    ['before the pane that is mounted again has it', false],
    ['in the pane that is mounted again', true],
  ])('holds back the next write until its own write ends when the user gave it up %s', (_name, taken) => {
    const [first, second] = [pane(), pane()];
    first.type('mine');
    first.write(true);
    first.become('mine');
    first.close();
    if (taken) second.type('mine');
    texts.giveUp(KEY);
    expect(kept(), 'the text that was given up').toBeUndefined();
    expect(texts.saving(KEY), 'its write is under way').toBe(true);
    first.write(false);
    first.become('mine');
    expect(kept(), 'the text after its write failed').toBeUndefined();
    expect(texts.saving(KEY), 'the write ended').toBe(false);
  });

  it('gives up the text of another closed pane while the write of a text that was given up is under way', () => {
    const [first, second] = [pane(), pane()];
    first.type('mine');
    first.close();
    second.type('other');
    second.write(true);
    second.become('other');
    second.close();
    texts.giveUp(KEY);
    expect(kept(), 'the text that is left').toBe('mine');
    texts.giveUp(KEY);
    expect(kept(), 'the text after both were given up').toBeUndefined();
    expect(texts.saving(KEY), 'the write is under way').toBe(true);
  });
});
