/** Focus, mouse, cursor, device, mode and size reports. */
const CSI_REPORT = /\x1b\[(?:[IO]|<\d+;\d+;\d+[mM]|M[\s\S]{3}|\??\d+;\d+R|[?>=]?[\d;]*c|\??\d+n|\??\d+;\d+\$y|[468];\d+;\d+t)/g;
/** The answers to a colour query and to a query of a setting; the terminal also gives them to queries in replayed output. */
const STRING_REPORT = /\x1b\](?:4;\d+|1[0-2]);rgb:[\da-f/]+(?:\x07|\x1b\\)|\x1bP[01]\$r[^\x1b]*\x1b\\/gi;

/** Terminal reports carry no edit to the prompt. Any other input belongs to the user. */
export function isUserInput(data: string): boolean {
  return data.replace(STRING_REPORT, '').replace(CSI_REPORT, '') !== '';
}
