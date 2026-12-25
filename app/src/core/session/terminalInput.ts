/** Terminal reports carry no edit to the prompt. Any other input belongs to the user. */
export function isUserInput(data: string): boolean {
  return data.replace(/\x1b\[(?:[IO]|<\d+;\d+;\d+[mM]|M[\s\S]{3}|\??\d+;\d+R|[?>=]?[\d;]*c|\??\d+n)/g, '') !== '';
}
