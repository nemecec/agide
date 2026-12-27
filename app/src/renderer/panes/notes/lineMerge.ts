import { lineEndingOf, withLineEnding } from '../../../core/editor/lineEndings';

/**
 * The rebase of a remote change onto unsaved local edits (0044 section 4.6): the remote change applies when it touches no
 * line that the user changed, and an append after the end of the text always applies. Any other overlap is a conflict that the banner shows.
 */

export type MergeResult = { readonly ok: true; readonly text: string } | { readonly ok: false };

/** One changed region of a text against its base: the base lines `[start, end)` are replaced by `lines`. */
interface Hunk {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

/** Above this many cells of the line table a text is compared as one region, which keeps a huge note from stalling the editor. */
const TABLE_LIMIT = 4_000_000;

/** The regions where `other` differs from `base`, in order, from a longest common subsequence of lines. */
export function hunksOf(base: readonly string[], other: readonly string[]): Hunk[] {
  let prefix = 0;
  while (prefix < base.length && prefix < other.length && base[prefix] === other[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < base.length - prefix && suffix < other.length - prefix && base[base.length - 1 - suffix] === other[other.length - 1 - suffix]) suffix += 1;
  const a = base.slice(prefix, base.length - suffix);
  const b = other.slice(prefix, other.length - suffix);
  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0 || b.length === 0 || (a.length + 1) * (b.length + 1) > TABLE_LIMIT) return [{ start: prefix, end: prefix + a.length, lines: b }];

  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? (table[(i + 1) * width + j + 1] as number) + 1 : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: { start: number; lines: string[] } | undefined;
  const close = (at: number): void => {
    if (open !== undefined) hunks.push({ start: prefix + open.start, end: prefix + at, lines: open.lines });
    open = undefined;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close(i);
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || (table[i * width + j + 1] as number) >= (table[(i + 1) * width + j] as number))) {
      open ??= { start: i, lines: [] };
      open.lines.push(b[j] as string);
      j += 1;
    } else {
      open ??= { start: i, lines: [] };
      i += 1;
    }
  }
  close(i);
  return hunks;
}

/** Two regions conflict when they share a base line or start at the same place; regions that only touch do not. */
const conflicts = (a: Hunk, b: Hunk): boolean => a.start === b.start || (a.start < b.end && b.start < a.end);

/** Adds `text` after the end of `current`, with one line break between them and none doubled (the rule of the core `appendText`). */
function appendAfter(current: string, text: string): string {
  return current === '' || current.endsWith('\n') ? current + text : `${current}\n${text}`;
}

/**
 * The text that `theirs` adds after the end of `base` when the addition starts at a line boundary, else `undefined`. An addition that
 * continues the last line of `base` is a change of that line and not an append.
 */
function appendedTo(base: string, theirs: string): string | undefined {
  if (!theirs.startsWith(base)) return undefined;
  const added = theirs.slice(base.length);
  if (base === '' || base.endsWith('\n')) return added;
  return added.startsWith('\n') ? added.slice(1) : undefined;
}

/** Whether `text` begins with the whole lines of `lines`. */
const beginsWithLines = (text: string, lines: string): boolean => text.startsWith(lines) && (lines.endsWith('\n') || text.length === lines.length || text[lines.length] === '\n');

const endsWithLines = (text: string, lines: string): boolean => text === lines || text.endsWith(`\n${lines}`);

const sameHunk = (a: Hunk, b: Hunk): boolean => a.start === b.start && a.end === b.end && a.lines.join('\n') === b.lines.join('\n') && a.lines.length === b.lines.length;

/**
 * Merges the user's text `mine` and the remote text `theirs`, both changed from `base`. A remote change that appends text at a line
 * boundary after the end of `base` applies after the user's text. When both sides appended and all of one addition begins the other, its
 * lines are taken once; additions that are only partly equal stand one after the other, so a line can double and none is lost. Otherwise
 * the line regions that each side changed must not meet. Two panes of one text share the editor, so `mine` can have the remote change
 * from the pane that merged it first: an addition that ends `mine` and a region that is the same on both sides are taken once. Line ends
 * are no change of a line: the merged text has those of `theirs`, and a `theirs` with mixed line ends does not merge.
 */
export function mergeRemote(base: string, mine: string, theirs: string): MergeResult {
  if (mine === base) return { ok: true, text: theirs };
  if (theirs === base) return { ok: true, text: mine };
  const ending = lineEndingOf(theirs) ?? lineEndingOf(mine);
  if (ending === 'mixed') return { ok: false };
  const merged = mergeLines(withLineEnding(base, '\n'), withLineEnding(mine, '\n'), withLineEnding(theirs, '\n'));
  return merged.ok && ending !== undefined ? { ok: true, text: withLineEnding(merged.text, ending) } : merged;
}

function mergeLines(base: string, mine: string, theirs: string): MergeResult {
  if (theirs === base) return { ok: true, text: mine };
  const appended = appendedTo(base, theirs);
  if (appended !== undefined) {
    const own = appendedTo(base, mine);
    if (own !== undefined && beginsWithLines(appended, own)) return { ok: true, text: theirs };
    if (own !== undefined && beginsWithLines(own, appended)) return { ok: true, text: mine };
    if (endsWithLines(mine, appended) && !endsWithLines(base, appended)) return { ok: true, text: mine };
    return { ok: true, text: appendAfter(mine, appended) };
  }

  const baseLines = base.split('\n');
  const mineHunks = hunksOf(baseLines, mine.split('\n'));
  const theirHunks = hunksOf(baseLines, theirs.split('\n')).filter((other) => !mineHunks.some((own) => sameHunk(own, other)));
  if (mineHunks.some((own) => theirHunks.some((other) => conflicts(own, other)))) return { ok: false };

  const all = [...mineHunks, ...theirHunks].sort((x, y) => x.start - y.start || x.end - y.end);
  const out: string[] = [];
  let at = 0;
  for (const hunk of all) {
    out.push(...baseLines.slice(at, hunk.start), ...hunk.lines);
    at = hunk.end;
  }
  out.push(...baseLines.slice(at));
  return { ok: true, text: out.join('\n') };
}

/** The lines of `after` that differ from `before`, one-based and inclusive; `undefined` when nothing was added or changed. */
export function changedLines(before: string, after: string): { readonly startLine: number; readonly endLine: number } | undefined {
  const a = before.split('\n');
  const b = after.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const end = b.length - suffix;
  return end > prefix ? { startLine: prefix + 1, endLine: end } : undefined;
}
