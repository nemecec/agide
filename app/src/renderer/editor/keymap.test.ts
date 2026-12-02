import { describe, expect, it, vi } from 'vitest';
import parity from '../../../../docs/parity.md?raw';
import { REVIEW_KEYS } from '../panes/review/reviewKeymap';
import { MONACO_KEYS_ALWAYS, MONACO_KEYS_CONTEXT, MONACO_KEYS_WRITABLE } from './monacoDefaultKeys';
import { ACCEPTED_ACCELERATOR_CLASHES, applyDisabledKeys, MONACO_DISABLED_KEYS, monacoScopeOf, normaliseChord, REVIEW_KEY_OVERLAPS, reviewChord } from './keymap';

const accelerators = (): string[] => [...parity.matchAll(/\bkey ([A-Za-z0-9+]+)/gu)].map((match) => match[1] ?? '');

describe('chords', () => {
  it('put the modifiers in the order Ctrl, Shift, Alt, Cmd and spell Cmd for CmdOrCtrl', () => {
    expect(normaliseChord('CmdOrCtrl+Alt+N'), 'Alt before Cmd').toBe('Alt+Cmd+N');
    expect(normaliseChord('CmdOrCtrl+Shift+N'), 'Shift before Cmd').toBe('Shift+Cmd+N');
    expect(normaliseChord('Shift+Control+Option+Command+x'), 'every modifier, a lower-case letter').toBe('Ctrl+Shift+Alt+Cmd+X');
    expect(normaliseChord('F2'), 'a function key').toBe('F2');
    expect(normaliseChord('CommandOrControl+Backspace'), 'a named key').toBe('Cmd+Backspace');
  });

  it('name a review key as the chord that triggers it', () => {
    expect(reviewChord({ key: 'j', action: 'next-hunk' }), 'a plain letter').toBe('J');
    expect(reviewChord({ key: 'J', shift: true, action: 'next-file' }), 'a shifted letter').toBe('Shift+J');
    expect(reviewChord({ key: 'Enter', meta: true, action: 'save-draft' }), 'Cmd+Enter').toBe('Cmd+Enter');
    expect(reviewChord({ key: 'F7', shift: true, action: 'previous-difference' }), 'a shifted function key').toBe('Shift+F7');
  });

  it('find where Monaco binds a chord', () => {
    expect(monacoScopeOf('Cmd+Z'), 'undo has no condition').toBe('always');
    expect(monacoScopeOf('Cmd+Backspace'), 'delete to the line start needs a writable editor').toBe('writable');
    expect(monacoScopeOf('Cmd+F'), 'find needs the editor focus').toBe('context');
    expect(monacoScopeOf('Shift+Cmd+N'), 'free').toBeUndefined();
  });
});

describe('the keys of the app and the keys of Monaco', () => {
  it('keep the editing keys that the record names', () => {
    for (const chord of ['Cmd+Z', 'Shift+Cmd+Z', 'Cmd+F', 'Cmd+G', 'Alt+Cmd+F', 'Cmd+/', 'Alt+Up', 'Alt+Down']) expect(monacoScopeOf(chord), `${chord} is a default binding of Monaco`).toBeDefined();
  });

  it('take no accelerator of the command registry that Monaco binds, except the ones accepted with a reason', () => {
    const found = accelerators();
    expect(found.length, 'the parity document lists the accelerators').toBeGreaterThan(0);
    const clashes = found.map((accelerator) => ({ accelerator, chord: normaliseChord(accelerator) })).filter(({ chord }) => monacoScopeOf(chord) !== undefined);
    const accepted = new Set(ACCEPTED_ACCELERATOR_CLASHES.map((entry) => entry.chord));
    expect(clashes.filter(({ chord }) => !accepted.has(chord)).map(({ accelerator }) => accelerator), 'accelerators that Monaco also binds, not yet accepted').toEqual([]);
    expect(ACCEPTED_ACCELERATOR_CLASHES.filter((entry) => !clashes.some(({ chord }) => chord === entry.chord)).map((entry) => entry.chord), 'accepted clashes that no accelerator has any more').toEqual([]);
  });

  it('give every accepted clash a reason', () => {
    for (const entry of ACCEPTED_ACCELERATOR_CLASHES) expect(entry.reason.length, `${entry.chord} says why it is accepted`).toBeGreaterThan(20);
  });

  it('use no review key that Monaco binds, except the ones listed with a reason', () => {
    const overlaps = REVIEW_KEYS.map(reviewChord).filter((chord) => monacoScopeOf(chord) !== undefined);
    const listed = new Set(REVIEW_KEY_OVERLAPS.map((entry) => entry.chord));
    expect(overlaps.filter((chord) => !listed.has(chord)), 'review keys that Monaco binds, not yet listed').toEqual([]);
    expect([...listed].filter((chord) => !overlaps.includes(chord)), 'listed overlaps that the review keymap no longer has').toEqual([]);
  });

  it('use review keys that never need a writable editor or an unconditional binding of Monaco', () => {
    for (const entry of REVIEW_KEY_OVERLAPS) expect(monacoScopeOf(entry.chord), `${entry.chord} is bound by Monaco only under a condition`).not.toBe('always');
  });

  it('have no default binding of Monaco for the keys the app turns off', () => {
    for (const name of MONACO_DISABLED_KEYS) {
      expect([...MONACO_KEYS_ALWAYS, ...MONACO_KEYS_WRITABLE, ...MONACO_KEYS_CONTEXT], `${name} has no default binding in this build`).not.toContain(name);
    }
  });
});

describe('applyDisabledKeys', () => {
  it('unbinds each disabled key with a rule that has no command', () => {
    const addKeybindingRules = vi.fn();
    applyDisabledKeys({ editor: { addKeybindingRules } as never, KeyCode: { F1: 59 } as never });
    expect(addKeybindingRules, 'one call').toHaveBeenCalledTimes(1);
    expect(addKeybindingRules.mock.calls[0]?.[0], 'F1 without a command').toEqual([{ keybinding: 59, command: null }]);
  });

  it('adds nothing when Monaco has no such key', () => {
    const addKeybindingRules = vi.fn();
    applyDisabledKeys({ editor: { addKeybindingRules } as never, KeyCode: {} as never });
    expect(addKeybindingRules, 'no call without a rule').not.toHaveBeenCalled();
  });
});
