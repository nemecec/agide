import { startsWithTaskNotification } from '../agents/normalise/taskNotification';
import { UNTRUSTED_DATA_TAG, UNTRUSTED_NONCE_BYTES } from './untrustedDataTag';

/** The name of an untrusted-data tag: its prefix and a nonce of exactly the digits that `newNonce` writes, in lower case. */
const UNTRUSTED_NAME = `${UNTRUSTED_DATA_TAG}[0-9a-f]{${UNTRUSTED_NONCE_BYTES * 2}}`;

/**
 * Blocks that the CLI writes into the text of a user record and that the user did not type, and the untrusted-data blocks that
 * the app writes around text of an agent (`core/coord/untrusted.ts`). The text of a block can hold text that an agent wrote,
 * such as the result of a background agent or the output of a command, so a block runs to the last closing tag of its name in
 * the record: a closing tag inside the block cannot end it.
 *
 * The CLI tags have no attributes. The tag of an untrusted-data block is its tag prefix and a nonce of lower-case hex digits,
 * and it may carry attributes: a space and then text on one line with no angle bracket, up to the first greater-than sign.
 * The app escapes the angle brackets in an attribute value and writes the value on one line, so a tag that it wrote has
 * exactly this shape, and a text that only looks like the tag, with another opening tag or a line break before its end,
 * hides no tag behind it. The name of the block holds the nonce, so each block has a closing tag of its own.
 */
const OPENING_TAG = new RegExp(
  `<(?:(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args|task-notification|user-prompt-submit-hook|bash-input|bash-stdout|bash-stderr)>|(${UNTRUSTED_NAME})(?=[ >]))`,
  'g',
);

const UNTRUSTED_CLOSING_TAG = new RegExp(`</(${UNTRUSTED_NAME})>`, 'g');

/** The position of the last closing tag of each untrusted-data name in the text, found in one pass whatever the number of names. */
function lastUntrustedClosings(text: string): Map<string, number> {
  const last = new Map<string, number>();
  for (const found of text.matchAll(UNTRUSTED_CLOSING_TAG)) last.set(found[1]!, found.index);
  return last;
}

/**
 * The text without its injected blocks, and the blocks in the order they stood. The parts of the text between the blocks
 * are joined with a line break and the ends of the result are trimmed, so a reference on one side of a block is neither lost
 * nor glued to a word on the other side, and the first line of the text is its first line that is no block. A text with no
 * block is returned as it is. A record that starts with a `<task-notification>` block is one block as a whole. Blocks that
 * overlap are one block, so text that an agent wrote cannot end a block by holding the closing tag of another one. An
 * opening tag with no closing tag of its name after it is text. The search is linear: the opening tags are found in one
 * pass and the last closing tag of a name is looked up once.
 */
export function splitInjectedSpans(text: string): { readonly rest: string; readonly spans: readonly string[] } {
  if (startsWithTaskNotification(text)) return { rest: '', spans: [text] };
  const opening = new RegExp(OPENING_TAG);
  const lastClosing = new Map<string, number>();
  const spans: string[] = [];
  const rest: string[] = [];
  let kept = 0;
  let start = 0;
  let end = 0;
  const flush = () => {
    if (end === 0) return;
    rest.push(text.slice(kept, start));
    spans.push(text.slice(start, end));
    kept = end;
  };
  let untrustedClosings: Map<string, number> | undefined;
  const stops = /[<>\r\n]/g;
  /** The end of the opening tag whose name ends at `from`: the first angle bracket or line break decides, and only a greater-than sign ends a tag. */
  const tagEnd = (from: number): number => {
    stops.lastIndex = from;
    const stop = stops.exec(text)?.index ?? -1;
    return stop !== -1 && text[stop] === '>' ? stop + 1 : -1;
  };
  for (let found = opening.exec(text); found !== null; found = opening.exec(text)) {
    const name = found[1] ?? found[2]!;
    if (found[2] !== undefined) {
      const afterTag = tagEnd(opening.lastIndex);
      if (afterTag < 0) continue;
      opening.lastIndex = afterTag;
    }
    if (found[2] !== undefined) untrustedClosings ??= lastUntrustedClosings(text);
    if (!lastClosing.has(name)) lastClosing.set(name, untrustedClosings?.get(name) ?? (found[2] === undefined ? text.lastIndexOf(`</${name}>`) : -1));
    const closing = lastClosing.get(name)!;
    if (closing < opening.lastIndex) continue;
    const blockEnd = closing + name.length + 3;
    if (found.index < end) {
      end = Math.max(end, blockEnd);
      continue;
    }
    flush();
    start = found.index;
    end = blockEnd;
  }
  flush();
  if (spans.length === 0) return { rest: text, spans };
  rest.push(text.slice(kept));
  return { rest: rest.filter((part) => part.trim() !== '').join('\n').trim(), spans };
}

const COMMAND_NAME = /^\/[^\s<>]+$/;
const COMMAND_TAG_ORDERS = [
  ['command-message', 'command-name', 'command-args'],
  ['command-name', 'command-message', 'command-args'],
] as const;

/**
 * The text of a slash command that the user typed. The CLI writes such a record as the tags `<command-message>`,
 * `<command-name>` and `<command-args>` and nothing else (a built-in command puts the name before the message), so the
 * record counts only when it holds exactly these tags, each at most once, in one of these two orders, with a name and with
 * optional white space between them. The name is one word that starts with `/`. The text is the name and the arguments. A record with
 * other text, a repeated tag, another order or another name is not this shape and gets no text here.
 */
export function slashCommandText(text: string): string | undefined {
  for (const order of COMMAND_TAG_ORDERS) {
    const found = new Map<string, string>();
    let rest = text.trim();
    for (const tag of order) {
      const opening = `<${tag}>`;
      if (!rest.startsWith(opening)) continue;
      const closing = rest.indexOf(`</${tag}>`, opening.length);
      if (closing < 0) break;
      found.set(tag, rest.slice(opening.length, closing));
      rest = rest.slice(closing + tag.length + 3).trimStart();
    }
    const name = found.get('command-name')?.trim();
    if (rest === '' && name && COMMAND_NAME.test(name)) return `${name} ${found.get('command-args') ?? ''}`.trim();
  }
  return undefined;
}

/** True for a transcript record that the CLI marks as context (`isMeta`), as part of a side chain or as a compaction summary: its text is not text of the user. */
export function isContextRecord(record: Readonly<Record<string, unknown>>): boolean {
  return Boolean(record['isMeta'] || record['isSidechain'] || record['isCompactSummary']);
}
