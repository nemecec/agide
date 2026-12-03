import type { AnchorSnapshot, SymbolHit, ThreadMessage, ThreadRecord } from '../../../core/review/schemas';
import type { Tone } from '../../ui/icons';
import { plainText } from './plainText';

/** What a thread zone says, as pure functions (0047 section 5.8). Everything an agent wrote is escaped by `plainText` before it is shown. */

export interface ChipWords {
  readonly label: string;
  readonly tone: Tone;
}

export const THREAD_STATE_CHIPS: Readonly<Record<ThreadRecord['state'], ChipWords>> = {
  draft: { label: 'Draft', tone: 'neutral' },
  open: { label: 'Open', tone: 'info' },
  resolved: { label: 'Resolved', tone: 'success' },
};

export const ANCHOR_CHIPS: Readonly<Record<'moved' | 'outdated', ChipWords>> = {
  moved: { label: 'Moved', tone: 'info' },
  outdated: { label: 'Outdated', tone: 'warning' },
};

export const REPLY_CHIPS: Readonly<Record<NonNullable<ThreadMessage['replyState']>, ChipWords>> = {
  done: { label: 'Done', tone: 'success' },
  not_done: { label: 'Not done', tone: 'warning' },
  question: { label: 'Question', tone: 'info' },
};

export const MESSAGE_STATE_WORDS: Readonly<Record<'draft' | 'sent', string>> = { draft: 'Draft', sent: 'Sent' };

export const OUTDATED_NOTICE = 'The code changed here; this comment no longer points at it.';
export const MOVED_NOTICE = 'The code moved; this comment follows it.';

/** The user's draft message at the end of the thread, if any: the one the composer edits. */
export function lastDraft(thread: Pick<ThreadRecord, 'messages'>): ThreadMessage | undefined {
  const last = thread.messages.at(-1);
  return last?.author === 'user' && last.state === 'draft' ? last : undefined;
}

/** A thread that was never sent can be deleted whole; otherwise only its draft message can go. */
export const neverSent = (thread: Pick<ThreadRecord, 'messages'>): boolean => thread.messages.every((message) => message.state !== 'sent');

/** The last reply of the agent, if it is the last message of the thread. */
export const lastAgentReply = (thread: Pick<ThreadRecord, 'messages'>): ThreadMessage | undefined => {
  const last = thread.messages.at(-1);
  return last?.author === 'agent' ? last : undefined;
};

const HOW_WORDS: Readonly<Record<SymbolHit['how'], string>> = {
  lexical: 'found by a text rule',
  hunk_section: "from the hunk's section line",
  language_server: 'from the language server',
  syntax_tree: 'from the syntax tree',
};

/** "function save, found by a text rule"; the name is agent text. */
export const symbolText = (symbol: SymbolHit): string => `${symbol.kind} ${plainText(symbol.name)}, ${HOW_WORDS[symbol.how]}`;

export interface SnapshotRow {
  readonly key: number;
  readonly selected: boolean;
  readonly text: string;
}

/** The context the agent will see, one row per line: a marker for the selected lines, the number on the anchored side, the mark and the text. */
export function snapshotRows(snapshot: AnchorSnapshot): SnapshotRow[] {
  const width = Math.max(1, ...snapshot.lines.map((line) => String(line.number ?? '').length));
  return snapshot.lines.map((line, key) => ({
    key,
    selected: line.selected,
    text: `${line.selected ? '>' : ' '} ${String(line.number ?? '').padStart(width)} ${line.mark} ${plainText(line.text)}`,
  }));
}

export const isAnchorSnapshot = (snapshot: ThreadRecord['snapshot']): snapshot is AnchorSnapshot => 'lines' in snapshot;
