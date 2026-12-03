import type { AgentWrites, Note, NoteObserve } from '../../../core/notes/types';

const OPEN_TASK_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[ \][ \t]+(\S.*)$/;

/**
 * The title for "Make task": the text of an unchecked `- [ ]` line that is not linked to a task yet. `line` is one-based; any other
 * line, a checked item and an item that already carries a task link answer `undefined`.
 */
export function taskTitleAt(text: string, line: number): string | undefined {
  const row = text.split('\n')[line - 1];
  if (row === undefined || row.includes('agide:task/')) return undefined;
  return OPEN_TASK_LINE.exec(row)?.[1]?.trim();
}

/** What the observation switch of the toolbar says and does for a note. */
export function observationSwitch(note: Pick<Note, 'observe'>): { readonly label: string; readonly next: NoteObserve; readonly on: boolean } {
  return note.observe === 'on-demand'
    ? { label: 'Agents in this folder can read this note. Switch off.', next: 'off', on: true }
    : { label: 'Agents ask before they read this note. Allow reading.', next: 'on-demand', on: false };
}

export const AGENT_WRITES_CHOICES: readonly { readonly mode: AgentWrites; readonly label: string }[] = [
  { mode: 'review', label: 'Ask me first' },
  { mode: 'apply', label: 'Apply at once' },
  { mode: 'none', label: 'Not allowed' },
];
