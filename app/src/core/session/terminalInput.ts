/** Focus, mouse, cursor, device, mode and size reports. */
const CSI_REPORT = /\x1b\[(?:[IO]|<\d+;\d+;\d+[mM]|M[\s\S]{3}|\??\d+;\d+R|[?>=]?[\d;]*c|\??\d+n|\??\d+;\d+\$y|[468];\d+;\d+t)/g;
/** The answers to a colour query and to a query of a setting; the terminal also gives them to queries in replayed output. */
const STRING_REPORT = /\x1b\](?:4;\d+|1[0-2]);rgb:[\da-f/]+(?:\x07|\x1b\\)|\x1bP[01]\$r[^\x1b]*\x1b\\/gi;

/** Terminal reports carry no edit to the prompt. Any other input belongs to the user. */
export function isUserInput(data: string): boolean {
  return data.replace(STRING_REPORT, '').replace(CSI_REPORT, '') !== '';
}

/** The part of `data` that can change the prompt or move its cursor. A mouse click counts, which `isUserInput` takes for a report. */
export function promptInput(data: string): string {
  return data.replace(STRING_REPORT, '').replace(CSI_REPORT, (report) => (isClick(report) ? report : ''));
}
/** Buttons below 32; the wheel and a movement have higher codes. */
function isClick(report: string): boolean {
  const button = /^\x1b\[<(\d+);/.exec(report)?.[1];
  if (button !== undefined) return Number(button) < 32;
  return report.startsWith('\x1b[M') && report.charCodeAt(3) - 32 < 32;
}

/** A bracketed paste: a line end in it adds a line. */
const PASTE = /\x1b\[200~[\s\S]*?\x1b\[201~/g;
/** An Enter behind a backslash or an Esc adds a line to the prompt. */
const ENTER = /(?<![\\\x1b])\r/g;
/** The Enters of `input` that can submit a prompt, and whether one of them ends it. `before` is the last character of the input before it. */
export function entersOf(before: string, input: string): { readonly count: number; readonly last: string; readonly atEnd: boolean } {
  const text = before + input.replace(PASTE, ' ');
  const enters = [...text.matchAll(ENTER)].map((match) => match.index).filter((index) => index >= before.length);
  return { count: enters.length, last: text.slice(-1), atEnd: enters.at(-1) === text.length - 1 };
}
