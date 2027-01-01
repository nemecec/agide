import type { editor } from 'monaco-editor/editor/editor.api.js';
import { lineEndingOf, withLineEnding, type LineEnding } from '../../core/editor/lineEndings';

/**
 * The text of a file in a Monaco model. A model has no byte order mark in its text and one line ending for all lines, so the marks are
 * kept beside the model and the line ending is set with the text. A text with mixed line ends shows with one line ending, and the text
 * itself is kept beside the model until an edit changes what is shown; the owner of a file makes the editor read-only.
 */

export const MIXED_LINE_ENDINGS_TEXT = 'The editor cannot keep the line ends of this file (LF and CRLF mixed, or a lone CR), so the file is read-only here.';

type Model = Pick<editor.ITextModel, 'getValue' | 'setValue' | 'getEOL' | 'pushEOL' | 'getFullModelRange' | 'pushStackElement' | 'pushEditOperations'>;

const LF = 0 satisfies editor.EndOfLineSequence.LF;
const CRLF = 1 satisfies editor.EndOfLineSequence.CRLF;

/** What a model leaves out of a text: the byte order marks in front of it, and mixed line ends with the lines that the model shows for them. */
interface Kept {
  readonly mark: string;
  readonly mixed?: { readonly shown: string; readonly body: string };
}

const kept = new WeakMap<object, Kept>();

/** Keeps what the model leaves out of `text`, and answers the text for the model. The model reports a change while it takes the text, so this goes first. */
function keep(model: Pick<Model, 'getEOL'>, text: string): { readonly body: string; readonly ending: LineEnding | 'mixed' | undefined } {
  const { mark, body } = split(text);
  const ending = lineEndingOf(body);
  if (ending !== 'mixed') {
    kept.set(model, { mark });
    return { body, ending };
  }
  const shown = withLineEnding(body, model.getEOL() as LineEnding);
  kept.set(model, { mark, mixed: { shown, body } });
  return { body: shown, ending };
}

function split(text: string): { readonly mark: string; readonly body: string } {
  const mark = /^\uFEFF*/u.exec(text)?.[0] ?? '';
  return { mark, body: text.slice(mark.length) };
}

/** Makes a model of `text`; `create` gets the text as the model takes it. */
export function createTextModel<M extends Pick<Model, 'getEOL'>>(text: string, create: (body: string) => M): M {
  const model = create(split(text).body);
  keep(model, text);
  return model;
}

/** The text of the model as the file has it. */
export function textOf(model: Model): string {
  const { mark, mixed } = kept.get(model) ?? { mark: '' };
  const shown = model.getValue();
  return mark + (mixed?.shown === shown ? mixed.body : shown);
}

export const showsText = (model: Model, text: string): boolean => textOf(model) === text;

/** Gives the model the text of another writer as one edit, so the cursor and the undo stack stay. */
export function editText(model: Model, text: string): void {
  const { body, ending } = keep(model, text);
  model.pushStackElement();
  if (ending !== undefined && ending !== 'mixed' && ending !== model.getEOL()) model.pushEOL(ending === '\n' ? LF : CRLF);
  // The shown lines can be the same while the line ends of the text become mixed: the edit tells the other editors of the model.
  if (ending === 'mixed' || model.getValue() !== body) model.pushEditOperations([], [{ range: model.getFullModelRange(), text: body }], () => null);
  model.pushStackElement();
}

/** Gives the model another text without a way back, for a read-only view. */
export function replaceText(model: Model, text: string): void {
  model.setValue(keep(model, text).body);
}

const ENDING_NAMES = { '\n': 'LF', '\r\n': 'CRLF', mixed: 'LF and CRLF mixed, or a lone CR,' } as const;

/** The sentence about line ends that differ between the two sides of a comparison, which shows them as equal lines; empty when they do not differ. */
export function lineEndsNote(left: string, right: string): string {
  const [a, b] = [lineEndingOf(left), lineEndingOf(right)];
  return a === undefined || b === undefined || a === b ? '' : ` The line ends differ too, which the comparison does not show: ${ENDING_NAMES[a]} on the left, ${ENDING_NAMES[b]} on the right.`;
}
