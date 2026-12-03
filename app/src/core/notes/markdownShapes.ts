import { LINK } from './craftedMarkdown';

/**
 * Markdown shapes for the timing tests of the extraction: each text starts with the line `LINK` and repeats one shape, or a mix
 * of them, up to the size asked for. The shapes are those on which a Markdown parser or a line scanner can spend more than
 * linear time: runs of link and reference starts, link definitions, closing parentheses, backtick runs, emphasis, wide tables,
 * long lines, deep lists and quotes, several list or quote markers on each line, headings with long tails, link destinations
 * that the URL parser refuses.
 */

const repeatTo = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** Backtick runs of length one, two, three and on, each followed by a letter, so no run closes an earlier one. */
function growingBackticks(size: number): string {
  let text = '';
  for (let run = 1; text.length < size; run += 1) text += `${'`'.repeat(run)}a`;
  return text.slice(0, size);
}

/** Lines of `unit`, each `width` characters wide, as one block. */
const linesOf = (unit: string, width: number, size: number): string => repeatTo(`${repeatTo(unit, width - 1)}\n`, size);

const SHAPES: Readonly<Record<string, (size: number) => string>> = {
  'link starts': (size) => repeatTo('[a](', size),
  'reference starts': (size) => repeatTo('[a][', size),
  'link definitions after a paragraph': (size) => `text\n${repeatTo('[a]:', size - 5)}`,
  'opening brackets': (size) => repeatTo('[', size),
  'opening brackets before a closing one and a link': (size) => `${repeatTo('[ ', size - 25)}] [a](https://c.example/)`,
  'closing brackets and parentheses': (size) => repeatTo('](', size),
  'a link that ends in many closing parentheses': (size) => `[a](http://x/${repeatTo(')', size - 13)}`,
  'a bare URL that ends in many closing parentheses': (size) => `http://x/${repeatTo(')', size - 9)}`,
  'backtick runs of growing length': growingBackticks,
  'backticks and brackets': (size) => repeatTo('[`', size),
  'single backticks': (size) => repeatTo('`a', size),
  'image starts': (size) => repeatTo('![a](', size),
  'angle starts': (size) => repeatTo('<a:', size),
  'html starts': (size) => repeatTo('<a ', size),
  'bare URL starts': (size) => repeatTo('http://', size),
  'escapes and entities': (size) => repeatTo('\\[&amp;', size),
  'nested emphasis in short blocks': (size) => repeatTo(`${'*a _b ~c '.repeat(100)}\n\n`, size),
  'strong and emphasis in short blocks': (size) => repeatTo(`${'**a *b* c** '.repeat(60)}\n\n`, size),
  'a wide table row': (size) => `| a | b |\n|---|---|\n${repeatTo('| x ', size - 20)}`,
  'a table of many short rows': (size) => `| a | b |\n|---|---|\n${repeatTo('| x | y |\n', size - 20)}`,
  'one long line of words and links': (size) => repeatTo('words and [a link](https://b.example/) ', size),
  'one long line of words': (size) => repeatTo('word ', size),
  'deep lists': (size) => repeatTo(`${Array.from({ length: 8 }, (_, index) => `${'  '.repeat(index)}- item [x](agide:task/t${String(index)})`).join('\n')}\n`, size),
  'deep quotes': (size) => repeatTo(`${'> '.repeat(15)}quoted [x](https://q.example/)\n`, size),
  'headings with long tails': (size) => linesOf('# a #', 400, size),
  'a heading of spaces': (size) => `# ${repeatTo(' ', size - 3)}x`,
  'a heading with spaces inside': (size) => `# a${repeatTo(' ', size - 5)}b`,
  'a line of spaces and tabs': (size) => `${repeatTo(' \t', size - 1)}x`,
  'setext underlines': (size) => repeatTo('a\n-\n', size),
  'task items': (size) => repeatTo('- [ ] [t](agide:task/t1) text\n', size),
  'code fences': (size) => repeatTo('```\n# not a heading\n```\n', size),
  'two list markers on each line': (size) => repeatTo('- - a\n', size),
  'four list markers on each line': (size) => repeatTo('- - - - a\n', size),
  'eight list markers on each line': (size) => repeatTo(`${'- '.repeat(8)}a\n`, size),
  'sixteen list markers on each line': (size) => repeatTo(`${'- '.repeat(16)}a\n`, size),
  'four numbered list markers on each line': (size) => repeatTo('1. 1. 1. 1. a\n', size),
  'four quote markers on each line': (size) => repeatTo('> > > > a\n', size),
  'sixteen quote markers on each line': (size) => repeatTo(`${'> '.repeat(16)}a\n`, size),
  'quote and list markers mixed, four on each line': (size) => repeatTo('> - > - a\n', size),
  'quote and list markers mixed, sixteen on each line': (size) => repeatTo(`${'> - '.repeat(8)}a\n`, size),
  'link destinations that are no URL': (size) => repeatTo('[a](h)', size),
};

export const MARKDOWN_SHAPE_NAMES: readonly string[] = Object.keys(SHAPES);

/** Each shape at `size` characters, the line `LINK` included. */
export function markdownShapes(size: number): Record<string, string> {
  const body = Math.max(size - LINK.length - 1, 0);
  const shapes: Record<string, string> = {};
  for (const [name, make] of Object.entries(SHAPES)) shapes[name] = `${LINK}\n${make(body)}`;
  shapes['a mix of every shape'] = `${LINK}\n${Object.values(SHAPES)
    .map((make) => make(Math.floor(body / MARKDOWN_SHAPE_NAMES.length) - 2))
    .join('\n\n')}`.slice(0, size);
  return shapes;
}
