import { describe, expect, it } from 'vitest';
import { REVIEW_KEYS, matchReviewKey } from './reviewKeymap';

const event = (key: string, extra: Partial<Parameters<typeof matchReviewKey>[0]> = {}) => ({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...extra });

describe('review keys', () => {
  it('map the keys of the diff to their actions', () => {
    expect(matchReviewKey(event('j'), { inComposer: false }), 'j').toBe('next-hunk');
    expect(matchReviewKey(event('K', { shiftKey: true }), { inComposer: false }), 'Shift+K').toBe('previous-file');
    expect(matchReviewKey(event('M', { shiftKey: true }), { inComposer: false }), 'Shift+M').toBe('mark-file-seen');
    expect(matchReviewKey(event('F7', { shiftKey: true }), { inComposer: false }), 'Shift+F7').toBe('previous-difference');
    expect(matchReviewKey(event('F7'), { inComposer: false }), 'F7').toBe('accessible-diff');
  });

  it('take Cmd+Enter only in the composer, and no key with Ctrl or Alt', () => {
    expect(matchReviewKey(event('Enter', { metaKey: true }), { inComposer: true }), 'Cmd+Enter in the composer').toBe('save-draft');
    expect(matchReviewKey(event('Enter', { metaKey: true }), { inComposer: false }), 'Cmd+Enter in the diff').toBeUndefined();
    expect(matchReviewKey(event('Enter'), { inComposer: true }), 'Enter in the composer is a line break').toBeUndefined();
    expect(matchReviewKey(event('j', { ctrlKey: true }), { inComposer: false }), 'Ctrl+J').toBeUndefined();
    expect(matchReviewKey(event('j', { altKey: true }), { inComposer: false }), 'Alt+J').toBeUndefined();
    expect(matchReviewKey(event('x'), { inComposer: false }), 'an unbound key').toBeUndefined();
  });

  it('bind each key and modifier once', () => {
    const names = REVIEW_KEYS.map((entry) => `${entry.key}|${String(entry.shift ?? false)}|${String(entry.meta ?? false)}|${String(entry.inComposer ?? false)}`);
    expect(new Set(names).size, 'no key is bound twice').toBe(names.length);
  });
});
