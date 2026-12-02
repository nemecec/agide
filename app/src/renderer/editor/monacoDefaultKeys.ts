/**
 * The default key bindings of the Monaco build the editor host loads (0047 section 5.2), as Electron accelerators with the modifiers in the
 * order Ctrl, Shift, Alt, Cmd. A snapshot read from the live keybinding service by the `keys` scenario of the editor probe; the
 * clash test of `keymap.test.ts` compares it with the accelerators of the command registry and with the review keymap. The keys
 * that only chords with `Cmd+K` start are one entry, `Cmd+K`.
 */
/** Keys with a binding that has no condition: Monaco acts on them whenever an editor has the focus. */
export const MONACO_KEYS_ALWAYS: readonly string[] = [
  'Cmd+A', 'Cmd+E', 'Cmd+Z', 'Ctrl+Shift+M', 'Shift+Cmd+Z',
];

/** Keys whose bindings all need a writable editor; the read-only diff of a review never sees them. */
export const MONACO_KEYS_WRITABLE: readonly string[] = [
  'Alt+Backspace', 'Alt+Cmd+.', 'Alt+Delete', 'Alt+[', 'Alt+]', 'Cmd+Backspace', 'Cmd+Delete', 'Cmd+F2', 'Cmd+[',
  'Cmd+]', 'Ctrl+Alt+Backspace', 'Ctrl+Alt+Delete', 'Ctrl+J', 'Ctrl+K', 'Ctrl+O', 'Ctrl+Shift+R', 'Ctrl+T', 'F2',
  'Shift+Alt+A', 'Shift+Alt+Down', 'Shift+Alt+F', 'Shift+Alt+O', 'Shift+Alt+Up', 'Shift+Cmd+,', 'Shift+Cmd+.',
  'Shift+Cmd+Enter', 'Shift+Cmd+F2', 'Shift+Cmd+K',
];

/** Keys whose bindings need a widget, a selection or another state of the editor. */
export const MONACO_KEYS_CONTEXT: readonly string[] = [
  'Alt+Cmd+Backspace', 'Alt+Cmd+C', 'Alt+Cmd+Down', 'Alt+Cmd+Enter', 'Alt+Cmd+Escape', 'Alt+Cmd+F', 'Alt+Cmd+L',
  'Alt+Cmd+P', 'Alt+Cmd+PageDown', 'Alt+Cmd+PageUp', 'Alt+Cmd+R', 'Alt+Cmd+Right', 'Alt+Cmd+Up', 'Alt+Cmd+W',
  'Alt+Cmd+[', 'Alt+Cmd+]', 'Alt+Down', 'Alt+Enter', 'Alt+Escape', 'Alt+F12', 'Alt+F8', 'Alt+Left', 'Alt+PageDown',
  'Alt+PageUp', 'Alt+Right', 'Alt+Up', 'Backspace', 'Cmd+.', 'Cmd+/', 'Cmd+C', 'Cmd+D', 'Cmd+Down', 'Cmd+Enter',
  'Cmd+Escape', 'Cmd+F', 'Cmd+F12', 'Cmd+F3', 'Cmd+G', 'Cmd+I', 'Cmd+K', 'Cmd+L', 'Cmd+Left', 'Cmd+PageDown',
  'Cmd+PageUp', 'Cmd+Right', 'Cmd+U', 'Cmd+Up', 'Ctrl+A', 'Ctrl+Alt+Cmd+Down', 'Ctrl+Alt+Cmd+End',
  'Ctrl+Alt+Cmd+Enter', 'Ctrl+Alt+Cmd+Escape', 'Ctrl+Alt+Cmd+Home', 'Ctrl+Alt+Cmd+PageDown', 'Ctrl+Alt+Cmd+PageUp',
  'Ctrl+Alt+Cmd+Right', 'Ctrl+Alt+Cmd+Up', 'Ctrl+Alt+End', 'Ctrl+Alt+Enter', 'Ctrl+Alt+Escape', 'Ctrl+Alt+Home',
  'Ctrl+Alt+Left', 'Ctrl+Alt+PageDown', 'Ctrl+Alt+PageUp', 'Ctrl+Alt+Right', 'Ctrl+Alt+Space', 'Ctrl+B',
  'Ctrl+Backspace', 'Ctrl+Cmd+Down', 'Ctrl+Cmd+End', 'Ctrl+Cmd+Enter', 'Ctrl+Cmd+Escape', 'Ctrl+Cmd+Home',
  'Ctrl+Cmd+PageDown', 'Ctrl+Cmd+PageUp', 'Ctrl+Cmd+Right', 'Ctrl+Cmd+Up', 'Ctrl+D', 'Ctrl+Delete', 'Ctrl+Down',
  'Ctrl+E', 'Ctrl+End', 'Ctrl+Enter', 'Ctrl+Escape', 'Ctrl+F', 'Ctrl+G', 'Ctrl+H', 'Ctrl+Home', 'Ctrl+N', 'Ctrl+P',
  'Ctrl+PageDown', 'Ctrl+PageUp', 'Ctrl+Right', 'Ctrl+Shift+A', 'Ctrl+Shift+Alt+Enter', 'Ctrl+Shift+Alt+Left',
  'Ctrl+Shift+Alt+Right', 'Ctrl+Shift+Cmd+Left', 'Ctrl+Shift+Cmd+Right', 'Ctrl+Shift+E', 'Ctrl+Shift+Enter',
  'Ctrl+Shift+Left', 'Ctrl+Shift+Right', 'Ctrl+Space', 'Ctrl+Up', 'Delete', 'Down', 'End', 'Enter', 'Escape', 'F12',
  'F3', 'F4', 'F7', 'F8', 'Home', 'Left', 'PageDown', 'PageUp', 'Right', 'Shift+Alt+Cmd+Down', 'Shift+Alt+Cmd+Left',
  'Shift+Alt+Cmd+PageDown', 'Shift+Alt+Cmd+PageUp', 'Shift+Alt+Cmd+Right', 'Shift+Alt+Cmd+Up', 'Shift+Alt+Enter',
  'Shift+Alt+F8', 'Shift+Alt+I', 'Shift+Alt+Left', 'Shift+Alt+Right', 'Shift+Backspace', 'Shift+Cmd+1',
  'Shift+Cmd+Down', 'Shift+Cmd+F12', 'Shift+Cmd+F3', 'Shift+Cmd+G', 'Shift+Cmd+L', 'Shift+Cmd+Left', 'Shift+Cmd+O',
  'Shift+Cmd+Right', 'Shift+Cmd+Space', 'Shift+Cmd+Up', 'Shift+Cmd+\\', 'Shift+Down', 'Shift+End', 'Shift+Enter',
  'Shift+Escape', 'Shift+F10', 'Shift+F12', 'Shift+F3', 'Shift+F4', 'Shift+F7', 'Shift+F8', 'Shift+Home',
  'Shift+Left', 'Shift+PageDown', 'Shift+PageUp', 'Shift+Right', 'Shift+Tab', 'Shift+Up', 'Space', 'Tab', 'Up',
];
