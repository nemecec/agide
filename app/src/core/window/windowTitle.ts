const TITLE_SEPARATOR = ' · ';

/** The longest a node title may be in the window title, the ellipsis included. */
const MAX_TITLE_PART = 80;

const ELLIPSIS = '…';

const LINE_BREAKS = /[\t\n\v\f\r\u0085]/g;
/** Control characters (C0, DEL, C1), format characters (bidirectional controls, zero-width characters, the byte order mark) and lone surrogates. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
/** Letters and marks that draw nothing: the Hangul fillers, the combining grapheme joiner, the Khmer inherent vowels and the blank braille pattern. */
const BLANK_LOOKING = /[\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/g;
/** The middle dot of the separator and the characters that look like it. */
const SEPARATOR_LOOKALIKES = /[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65]/g;

export interface WindowTitleInput {
  /** The profile and app name, such as `Work · Agide`, or `Agide`. */
  readonly base: string;
  /** The focused tree node and the title of its parent folder. */
  readonly node?: { readonly title: string; readonly parentTitle?: string | undefined } | undefined;
}

/** Text that is safe in a window title: no invisible or direction-changing characters, one line, single spaces. */
function plain(text: string): string {
  return text.replace(LINE_BREAKS, ' ').replace(INVISIBLE, '').replace(BLANK_LOOKING, '').replace(/\s+/g, ' ').trim();
}

/** Cuts at a character, never inside a surrogate pair. */
function capped(text: string): string {
  const characters = Array.from(text);
  if (characters.length <= MAX_TITLE_PART) return text;
  return `${characters.slice(0, MAX_TITLE_PART - 1).join('').trimEnd()}${ELLIPSIS}`;
}

/** A node title in the window title: cleaned, with no look-alike of the separator that could make one part read as two, and cut. */
const nodePart = (part: string): string => capped(plain(part).replace(SEPARATOR_LOOKALIKES, '-'));

/**
 * The title of the app window: `<node title> · <parent title> · <base>`. A node title can come from an agent, so each
 * part is cleaned, and a part that is empty afterwards is left out. The base is cleaned and never cut.
 */
export function buildWindowTitle({ base, node }: WindowTitleInput): string {
  const parts = [node?.title, node?.parentTitle].map((part) => (part === undefined ? '' : nodePart(part)));
  return [...parts, plain(base)].filter((part) => part !== '').join(TITLE_SEPARATOR);
}
