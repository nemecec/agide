import type { ReviewKey } from '../panes/review/reviewKeymap';
import { MONACO_KEYS_ALWAYS, MONACO_KEYS_CONTEXT, MONACO_KEYS_WRITABLE } from './monacoDefaultKeys';
import type { Monaco } from './monacoLoader';

/**
 * The keys of Monaco that the app keeps and the ones it turns off (0047 section 5.2). Monaco keeps its editing keys, find, undo
 * and redo, comment and move lines; the command palette is not part of the build, and F1 is unbound as well. The clash test of
 * `keymap.test.ts` compares the accelerators of the command registry and the review keymap with the default bindings of Monaco.
 */
export const MONACO_DISABLED_KEYS: readonly string[] = ['F1'];

/** Unbinds the keys in `MONACO_DISABLED_KEYS`: a rule with no command shadows Monaco's own binding of the key. */
export function applyDisabledKeys(monaco: Pick<Monaco, 'editor' | 'KeyCode'>): void {
  const rules = MONACO_DISABLED_KEYS.flatMap((name) => {
    const code = (monaco.KeyCode as unknown as Record<string, number | undefined>)[name];
    return code === undefined ? [] : [{ keybinding: code, command: null }];
  });
  if (rules.length > 0) monaco.editor.addKeybindingRules(rules);
}

const MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt', 'Cmd'] as const;
const MODIFIER_NAMES: Readonly<Record<string, (typeof MODIFIER_ORDER)[number]>> = {
  cmd: 'Cmd',
  command: 'Cmd',
  cmdorctrl: 'Cmd',
  commandorcontrol: 'Cmd',
  super: 'Cmd',
  meta: 'Cmd',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  shift: 'Shift',
  alt: 'Alt',
  option: 'Alt',
};

/** An Electron accelerator in the one spelling of the snapshot: modifiers in the order Ctrl, Shift, Alt, Cmd, `CmdOrCtrl` as Cmd (the app runs on macOS), a letter in capitals. */
export function normaliseChord(accelerator: string): string {
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  const modifiers = new Set(parts.flatMap((part) => MODIFIER_NAMES[part.toLowerCase()] ?? []));
  const spelled = key.length === 1 ? key.toUpperCase() : key;
  return [...MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)), spelled].join('+');
}

/** The chord a review key is triggered by. */
export const reviewChord = (entry: ReviewKey): string => normaliseChord([entry.shift === true ? 'Shift' : '', entry.meta === true ? 'Cmd' : '', entry.key].filter((part) => part !== '').join('+'));

const SCOPES: readonly [string, ReadonlySet<string>][] = [
  ['always', new Set(MONACO_KEYS_ALWAYS)],
  ['writable', new Set(MONACO_KEYS_WRITABLE)],
  ['context', new Set(MONACO_KEYS_CONTEXT)],
];

/** Where Monaco binds a chord by default: `always` (no condition), `writable` (a writable editor only), `context` (a widget or another state), or undefined when it does not. */
export function monacoScopeOf(chord: string): 'always' | 'writable' | 'context' | undefined {
  return SCOPES.find(([, chords]) => chords.has(chord))?.[0] as 'always' | 'writable' | 'context' | undefined;
}

export interface AcceptedClash {
  readonly chord: string;
  readonly reason: string;
}

/**
 * Accelerators of the command registry that Monaco also binds. No accelerator is wired to a menu yet, so none of them
 * takes a key from an editor today; the reason says what must hold when one is wired.
 */
export const ACCEPTED_ACCELERATOR_CLASHES: readonly AcceptedClash[] = [
  { chord: 'Cmd+Z', reason: 'layout_undo: an application menu accelerator would run before the editor and shadow its undo, so the menu item must stay inactive while an editor has the focus.' },
  { chord: 'F2', reason: 'ui_rename_node acts on the tree; Monaco binds F2 to rename only with a rename provider, and the build has none.' },
  { chord: 'Cmd+Backspace', reason: 'ui_remove_node acts on the tree; Monaco binds it to delete to the line start in a writable editor, so the tree must have the focus.' },
];

export interface ReviewOverlap {
  readonly chord: string;
  readonly reason: string;
}

/** Keys of the review keymap that Monaco binds as well, each under a condition that the review's read-only diff does not meet at the same time. */
export const REVIEW_KEY_OVERLAPS: readonly ReviewOverlap[] = [
  { chord: 'F7', reason: "Monaco's own accessible diff viewer, which the keymap names as an action and Monaco runs" },
  { chord: 'Shift+F7', reason: "Monaco's own accessible diff viewer, backwards" },
  { chord: 'Enter', reason: 'Monaco uses Enter only in its find, rename, suggest and code action widgets, none of which the diff opens' },
  { chord: 'Escape', reason: 'Monaco uses Escape to close a widget or drop a selection, which is what the key should do first' },
  { chord: 'Cmd+Enter', reason: 'inserts a line below in a writable editor, and the review binds it inside a composer only' },
];
