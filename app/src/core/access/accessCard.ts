import { cutAtCharacter } from '../inbox/text';
import { ACCESS_ITEM_ORIGIN, QUIET_DENY_ACTIONS, type AccessAction, type AccessDetail, type AccessGrant, type AccessRequestRecord, type AccessScope, type AccessTargetKind } from './types';

/**
 * The app text and the rules of the access card (0043 section 4.9) that need no React: the title line, the scopes the card
 * shows, the labels and hints of the buttons, the expected values a decision carries back and a line diff of the detail.
 * Every text here is the app's; agent text reaches the card only through the detail block.
 */

export const ACCESS_CARD_TITLE: Readonly<Record<AccessAction, string>> = {
  'note.read': 'The agent asks to read this note.',
  'note.change': 'The agent asks to change this note.',
  'note.remove': 'The agent asks to remove these notes.',
  'mount.read': 'The agent asks to read this file or list this folder.',
  'mount.write': 'The agent asks to write this file in the mount.',
  'resource.define': 'The agent asks to share a resource.',
  'session.label': 'The agent proposes a label on its own session.',
  'message.reach': 'The agent asks to message a task session it started.',
};

/** What "Allow for this session" lets the session do, next to the button. */
export const SESSION_HINT: Readonly<Record<AccessAction, string>> = {
  'note.read': 'Later reads of this note by this session need no card until the session ends.',
  'note.change': 'Later changes of this session to this note, edits included, apply without a card until the session ends.',
  'note.remove': '',
  'mount.read': 'Later listings and reads of this path by this session need no card until the session ends.',
  'mount.write': 'Later writes of this session to this file apply without a card until the session ends or the mount turns read-only.',
  'resource.define': '',
  'session.label': '',
  'message.reach': 'Later messages of this agent to this task session need no card until this run of the agent ends or the task session ends.',
};

/** The setting that "Allow always" changes, next to the button. */
export const ALWAYS_HINT: Readonly<Record<AccessAction, string>> = {
  'note.read': "Sets the note's agent reading to on demand.",
  'note.change': "Sets the note's agent writes to apply.",
  'note.remove': '',
  'mount.read': "Sets the mount's agent access to read.",
  'mount.write': '',
  'resource.define': '',
  'session.label': '',
  'message.reach': 'Lets swarm agents message the tasks they start without asking.',
};

export const READ_ONLY_WRITE_HINT = 'This mount is read-only. Agide performs this one write; the mount stays read-only.';
export const REMOVAL_COPY_HINT = 'Agide keeps a recovery copy of each removed note for 30 days unless the notes settings say otherwise.';
export const CALL_WAITS_HINT = 'The agent waits for your decision.';
export const CALL_ENDED_HINT = "The agent's call ended; it is told when you decide.";
export const SESSION_CLOSED_HINT = 'The session was closed. Your decision still applies, but no agent hears of it.';
export const TARGET_MOVED_TEXT = 'The target changed after this card showed it. Check the new detail and decide again.';
export const EXPIRED_HINT = 'The time for this request ran out before an answer was complete. An agent that still needs it can ask again.';
/** The card of a pending request whose action has started, as after a store that refused the outcome or an end of the app meanwhile. */
export const OUTCOME_UNKNOWN_HINT = 'An earlier Allow started this action, and its outcome is not stored. Look at the target before you answer.';
export const SESSION_ENDED_TEXT = 'The session has no running process any more, so it takes no session grant. Allow once, always or deny.';

/** Items of access requests, which the access card part answers in the inbox. */
export const isAccessRequestOrigin = (origin: string): boolean => origin === ACCESS_ITEM_ORIGIN;

const DISMISS_DENIES = 'Denies the request and hides this item.';

/** What the quiet deny after a dismissal refuses: keyed by session, action, target and path, and only while the session runs. */
const QUIET_DENY_TEXT: Readonly<Partial<Record<AccessAction, string>>> = {
  'note.read': 'Later reads of this note by this session are refused without a card until the session ends.',
  'mount.read': 'Later reads of this path by this session are refused without a card until the session ends.',
  'note.remove': 'Later removals of these notes by this session are refused without a card until the session ends.',
};

/** The title of the inbox card's dismiss button for an access request: a dismissal is the user's deny, with its quiet deny. */
export function accessDismissTitle(payload: unknown): string {
  const action = (payload as { action?: unknown } | undefined)?.action;
  const quiet = typeof action === 'string' && (QUIET_DENY_ACTIONS as readonly string[]).includes(action) ? QUIET_DENY_TEXT[action as AccessAction] : undefined;
  return quiet === undefined ? DISMISS_DENIES : `${DISMISS_DENIES} ${quiet}`;
}

const ALWAYS_REACH_LABEL = 'Always allow swarm agents to message the tasks they start';

/** The label of the always button: it names the target kind, except for a message to a task session, where it changes a setting of every swarm. */
export const alwaysLabel = (record: Pick<AccessRequestRecord, 'action' | 'target'>): string => (record.action === 'message.reach' ? ALWAYS_REACH_LABEL : `Allow always for this ${record.target.kind}`);
const OPEN_LABEL: Readonly<Record<AccessTargetKind, string>> = { note: 'Open note', mount: 'Open file', resource: 'Open resource', session: 'Open session' };
export const openLabel = (record: Pick<AccessRequestRecord, 'target'>): string => OPEN_LABEL[record.target.kind];

/** The scopes the card shows: those the owner offered, without the session scope for a session that has no running process. */
export function cardScopes(record: Pick<AccessRequestRecord, 'offered'>, sessionRuns: boolean): readonly AccessScope[] {
  return record.offered.filter((scope) => scope !== 'session' || sessionRuns);
}

/** A write in a mount that offers no session scope is a write into a read-only mount (0046 decision 4). */
export const isReadOnlyWrite = (record: Pick<AccessRequestRecord, 'action' | 'offered'>): boolean => record.action === 'mount.write' && !record.offered.includes('session');

/** A pending request whose delivery failed belongs to a closed session (`SqliteAccessBroker.sessionClosed`). */
export function callHint(record: Pick<AccessRequestRecord, 'callState' | 'delivery'>): string {
  if (record.delivery === 'failed') return SESSION_CLOSED_HINT;
  return record.callState === 'waiting' ? CALL_WAITS_HINT : CALL_ENDED_HINT;
}

/** The fields of `access_decide` that carry back what the card showed. */
export function expectedOf(detail: AccessDetail): { expectedRevision?: number; expectedSha256?: string | null; expectedDigest?: string } {
  return {
    ...(detail.diff?.revision === undefined ? {} : { expectedRevision: detail.diff.revision }),
    ...(detail.diff?.sha256 === undefined ? {} : { expectedSha256: detail.diff.sha256 }),
    ...(detail.digest === undefined ? {} : { expectedDigest: detail.digest }),
  };
}

export type DiffLine = { readonly kind: 'same' | 'added' | 'removed'; readonly text: string };

/** Above this many line pairs the diff shows the old text removed and the new text added, without matching lines. */
const DIFF_CELLS_MAX = 4_000_000;

/** A line diff by the longest common subsequence, in the order of a unified diff. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  return matchLines(a, b);
}

function matchLines(a: string[], b: string[]): DiffLine[] {
  if (a.length * b.length > DIFF_CELLS_MAX) return [...a.map((text) => ({ kind: 'removed' as const, text })), ...b.map((text) => ({ kind: 'added' as const, text }))];
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j] ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'same', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0)) {
      lines.push({ kind: 'removed', text: a[i] ?? '' });
      i += 1;
    } else {
      lines.push({ kind: 'added', text: b[j] ?? '' });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) lines.push({ kind: 'removed', text: a[i] ?? '' });
  for (; j < b.length; j += 1) lines.push({ kind: 'added', text: b[j] ?? '' });
  return lines;
}

const PREVIEW_LINES = 200;
const PREVIEW_CHARS = 16_000;

export function accessDiffPreview(before: string, after: string) {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  const compared = (a.length - start - end) * (b.length - start - end) <= DIFF_CELLS_MAX;
  const identical = before === after;
  if (!compared) return { lines: [] as DiffLine[], compared, identical, omittedChanged: 0, omittedEqual: start + end, omittedCharacters: 0 };
  const all: DiffLine[] = [
    ...a.slice(0, start).map((text): DiffLine => ({ kind: 'same', text })),
    ...matchLines(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...a.slice(a.length - end).map((text): DiffLine => ({ kind: 'same', text })),
  ];
  const changed = all.flatMap((line, index) => line.kind === 'same' ? [] : [index]);
  const selected = new Set(changed.slice(0, PREVIEW_LINES));
  for (const index of [...selected]) {
    for (const offset of [-2, -1, 1, 2]) {
      const neighbor = index + offset;
      if (selected.size < PREVIEW_LINES && all[neighbor]?.kind === 'same') selected.add(neighbor);
    }
  }
  if (all.length <= PREVIEW_LINES || identical) {
    for (let index = 0; index < Math.min(all.length, PREVIEW_LINES); index++) selected.add(index);
  }
  const perLine = Math.floor(PREVIEW_CHARS / Math.max(1, selected.size));
  let omittedCharacters = 0;
  const lines = [...selected].sort((a, b) => a - b).map((index): DiffLine => {
    const line = all[index]!;
    if (line.text.length <= perLine) return line;
    const shown = cutAtCharacter(line.text, perLine - 1);
    omittedCharacters += line.text.length - shown.length;
    return { kind: line.kind, text: shown + '…' };
  });
  const drawnChanges = lines.filter((line) => line.kind !== 'same').length;
  return { lines, compared, identical, omittedChanged: changed.length - drawnChanges, omittedEqual: all.length - changed.length - (lines.length - drawnChanges), omittedCharacters };
}

/** A size for the item lines of a removal. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const GRANT_ACTION: Readonly<Record<AccessAction, string>> = {
  'note.read': 'Read the note',
  'note.change': 'Change the note',
  'note.remove': 'Remove notes',
  'mount.read': 'Read or list a path',
  'mount.write': 'Write a file',
  'resource.define': 'Share a resource',
  'session.label': 'Label its own session',
  'message.reach': 'Message a task session it started',
};

/** The action column of the grants table: what the session may do, or what it is refused without a card. */
export const grantLabel = (grant: Pick<AccessGrant, 'action' | 'effect'>): string => (grant.effect === 'allow' ? GRANT_ACTION[grant.action] : `${GRANT_ACTION[grant.action]}: denied, no card`);
