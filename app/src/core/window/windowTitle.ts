import { capLine, plainLine } from './plainLine';

const TITLE_SEPARATOR = ' · ';

/** The longest a node title may be in the window title, the ellipsis included. */
const MAX_TITLE_PART = 80;

/** The middle dot of the separator and the characters that look like it. */
const SEPARATOR_LOOKALIKES = /[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65]/g;

export interface WindowTitleInput {
  /** The profile and app name, such as `Work · Agide`, or `Agide`. */
  readonly base: string;
  /** The focused tree node and the title of its parent folder. */
  readonly node?: { readonly title: string; readonly parentTitle?: string | undefined } | undefined;
}

/** A node title in the window title: cleaned, with no look-alike of the separator that could make one part read as two, and cut. */
const nodePart = (part: string): string => capLine(plainLine(part).replace(SEPARATOR_LOOKALIKES, '-'), MAX_TITLE_PART);

/**
 * The title of the app window: `<node title> · <parent title> · <base>`. A node title can come from an agent, so each
 * part is cleaned, and a part that is empty afterwards is left out. The base is cleaned and never cut.
 */
export function buildWindowTitle({ base, node }: WindowTitleInput): string {
  const parts = [node?.title, node?.parentTitle].map((part) => (part === undefined ? '' : nodePart(part)));
  return [...parts, plainLine(base)].filter((part) => part !== '').join(TITLE_SEPARATOR);
}
