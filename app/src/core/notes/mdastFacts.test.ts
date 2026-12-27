import { describe, expect, it } from 'vitest';
import {
  createNoteFactsExtractor,
  extractMdastFacts,
  extractNoteFacts,
  MDAST_MAX_BACKTICKS_PER_BLOCK,
  MDAST_MAX_BRACKETS_PER_BLOCK,
  MDAST_MAX_CHARS,
  MDAST_MAX_CONTAINER_MARKERS,
  MDAST_MAX_LINES,
  MDAST_MAX_MARKER_RUN,
  MDAST_MAX_MARKERS_PER_BLOCK,
  MDAST_MAX_NESTING,
  withinMdastBounds,
} from './mdastFacts';
import { CRAFTED, LINK } from './craftedMarkdown';
import { scanMarkdown, type MarkdownFacts } from './markdown';
import type { NoteLink } from './types';
import { describeMarkdownFactsContract } from './markdownFactsContract';
import { markdownShapes } from './markdownShapes';
import { fastestRun, GROWTH_SIZE_FACTOR, growthProblem, measureGrowth, TIME_CEILING_MS } from './timeGrowth';

describeMarkdownFactsContract('extractMdastFacts', extractMdastFacts);

describe('extractMdastFacts on shapes outside the contract', () => {
  const targets = (text: string): string[] => extractMdastFacts(text).links.map((link) => link.target);

  it('reads the text of a heading with emphasis and code, and finds setext headings', () => {
    const facts = extractMdastFacts('# A *big* `plan`\n\nSecond\n------\n');
    expect(facts.headings, 'inline markup leaves its text; a setext heading counts').toEqual([
      { depth: 1, text: 'A big plan', line: 1 },
      { depth: 2, text: 'Second', line: 3 },
    ]);
  });

  it('takes link definitions once and no images, raw HTML or references', () => {
    expect(targets('[x][ref] and ![pic](https://img.example/a.png) <a href="https://html.example/">h</a>\n\n[ref]: https://def.example/'), 'only the definition is a link').toEqual(['https://def.example/']);
  });

  it('takes a www literal as an http link, as the rendered view shows it', () => {
    expect(targets('see www.example.com/page now'), 'the GFM literal autolink').toEqual(['http://www.example.com/page']);
  });

  it('marks a task line for its own text and not for the items nested under it', () => {
    const facts = extractMdastFacts('- [ ] [Parent](agide:task/p)\n  - child [C](agide:task/c)\n  - [x] [Done](agide:task/d)\n');
    expect(facts.links.map((link) => [link.target, link.taskLine, link.line]), 'the plain nested item is no task line').toEqual([
      ['p', true, 1],
      ['c', false, 2],
      ['d', true, 3],
    ]);
  });

});

describe('extractNoteFacts', () => {
  it('uses mdast for a text up to the size limit and the line scanner above it', () => {
    const setext = 'Title\n=====\n';
    expect(extractNoteFacts(setext).headings.map((heading) => heading.text), 'mdast finds a setext heading').toEqual(['Title']);
    expect(extractNoteFacts(`${'x'.repeat(MDAST_MAX_CHARS)}\n${setext}`).headings, 'the scanner knows ATX headings only').toEqual([]);
    expect(extractNoteFacts(`# A\n${'y'.repeat(MDAST_MAX_CHARS)}\n[l](https://a.example/)`).links.map((link) => link.target), 'links are still found above the limit').toEqual(['https://a.example/']);
  });

  const paragraphs = (size: number): string => `${'Ordinary words of a paragraph. '.repeat(10)}\n\n`.repeat(Math.ceil(size / 312));

  it('reads the whole lines of a long note within the size limit with mdast, and the rest with the scanner', () => {
    const start = '# A *big* plan\n\nSecond\n------\n\nsee www.example.com\n\n';
    const filler = paragraphs(MDAST_MAX_CHARS);
    const text = `${start}${filler}# Later *one*\n[the task](agide:task/t-late)\n`;
    const late = text.split('\n').length - 2;
    const facts = extractNoteFacts(text);
    expect(facts.headings.map((heading) => [heading.text, heading.line]), 'mdast headings of the first part, scanner headings after it').toEqual([
      ['A big plan', 1],
      ['Second', 3],
      ['Later *one*', late],
    ]);
    expect(facts.links.map((link) => [link.target, link.line]), 'the www literal of the first part and the task link at the end').toEqual([
      ['http://www.example.com', 6],
      ['t-late', late + 1],
    ]);
  });

  it('gives mdast no part of a text whose first part is outside a bound, or that has no line break within the size limit', () => {
    const calls: string[] = [];
    const extract = createNoteFactsExtractor((text) => {
      calls.push(text);
      return extractMdastFacts(text);
    });
    const crowded = `# Plan\n${']'.repeat(MDAST_MAX_BRACKETS_PER_BLOCK + 1)}\n\n${paragraphs(MDAST_MAX_CHARS)}`;
    expect(extract(crowded).headings.map((heading) => heading.text), 'the scanner found the heading').toEqual(['Plan']);
    expect(extract(`${'word '.repeat(MDAST_MAX_CHARS)}\n# Plan`).headings.map((heading) => heading.text), 'the scanner found the heading after the first line').toEqual(['Plan']);
    const listed = `# Plan\n${'- - - - a\n'.repeat(MDAST_MAX_CONTAINER_MARKERS / 4 + 1)}\n${paragraphs(MDAST_MAX_CHARS)}`;
    expect(extract(listed).headings.map((heading) => heading.text), 'the scanner found the heading of a text whose first part has too many list markers').toEqual(['Plan']);
    expect(calls, 'mdast read none of the texts').toEqual([]);
  });

  it('keeps a link at any column of a long one-line paragraph of a note above the bounds', () => {
    const line = `${'word '.repeat(240)}[the task](agide:task/t-late) and more words ${'word '.repeat(60)}`;
    for (const size of [MDAST_MAX_CHARS, 35_000]) {
      const text = `# Plan\n\n${paragraphs(size)}${line}\n`;
      expect(line.indexOf('[the task]'), 'the link lies beyond column one thousand').toBeGreaterThan(1_000);
      expect(extractNoteFacts(text).links.map((link) => link.target), `the late link of a note of ${String(text.length)} characters`).toEqual(['t-late']);
    }
  });
});

describe('the line scanner and mdast on ordinary notes', () => {
  /** Constructs of ordinary notes on which the two readers agree. */
  const SAME: Readonly<Record<string, string>> = {
    'an ATX heading': '# Plan\n\ntext',
    'an ATX heading with a closing sequence': '## Steps ##\n',
    'an inline link': 'see [the spec](https://b.example/spec) today',
    'an inline link with a title': '[the spec](https://b.example/spec "Spec")',
    'a link in emphasis': '*see [x](https://e.example/)* and **[y](agide:task/t-1)**',
    'agide links of each kind': '[t](agide:task/t-1) [n](agide:note/n-1) [d](agide:node/d-1) [i](agide:item/i-1)',
    'an autolink': 'at <https://a.example/doc> now',
    'a bare URL': 'see https://c.example/q?a=1&b=2 now',
    'a URL in parentheses': '(see https://c.example/q)',
    'a reference link and its definition': '[x][ref]\n\n[ref]: https://def.example/',
    'an angle destination without a space': '[a](<https://a.example/x>)',
    'task lines': '- [ ] [Write](agide:task/t-1)\n- [x] [Build](agide:task/t-2) see https://ci.example/42\n- plain [n](agide:note/n-1)\n1. [ ] numbered [N](agide:task/t-3)\n',
    'a plain item under a task': '- [ ] [P](agide:task/p)\n  - child [C](agide:task/c)\n',
    'a table': '| Item | Link |\n|---|---|\n| a | [cell](https://cell.example/) |\n',
    'a code fence': '```ts\n# not a heading\nconst url = "https://fenced.example/";\n```\n',
    'a code span': 'the call `[x](https://code.example/)` is code, [y](https://out.example/) is not',
    'a backslash before a backtick': 'a \\` and [x](https://out.example/) `',
    'two backslashes before a code span': 'a \\\\`[x](https://code.example/)` and [y](https://out.example/)',
    'a backslash before two backticks': 'a \\``[x](https://code.example/)` and [y](https://out.example/)',
    'a backslash at the end of a code span': '`[x](https://code.example/)\\` and [y](https://out.example/) `',
    'a quote': '> A quote with [a link](https://q.example/) inside.\n',
    'a nested list': '- one\n  - two with https://two.example/path\n    - three\n',
    'links to schemes that do not act': '[x](javascript:void(0)) [y](file:///tmp/x)',
  };

  for (const [name, text] of Object.entries(SAME)) {
    it(`gives the same headings and links for ${name}`, () => {
      expect(scanMarkdown(text), 'the facts of the scanner are those of mdast').toEqual(extractMdastFacts(text));
    });
  }

  it('finds headings and links in the constructs of the table', () => {
    const facts = Object.values(SAME).map(extractMdastFacts);
    expect(facts.filter((found) => found.headings.length > 0).length, 'rows with headings').toBeGreaterThan(1);
    expect(facts.filter((found) => found.links.length > 0).length, 'rows with links').toBeGreaterThan(10);
    expect(facts.some((found) => found.links.some((link) => link.taskLine)), 'a row with a task line').toBe(true);
  });

  const url = (target: string, line = 1): NoteLink => ({ targetKind: 'url', target, line, taskLine: false });
  /** Constructs on which the two readers differ, each with what the scanner and mdast find: the facts of a note outside the bounds after its first part. */
  const DIFFERS: readonly { readonly name: string; readonly text: string; readonly scanner: MarkdownFacts; readonly mdast: MarkdownFacts }[] = [
    {
      name: 'an ATX heading with inline markup: the scanner keeps the markup in the text',
      text: '# A *big* `plan` [x](https://h.example/)\n',
      scanner: { headings: [{ depth: 1, text: 'A *big* `plan` [x](https://h.example/)', line: 1 }], links: [url('https://h.example/')] },
      mdast: { headings: [{ depth: 1, text: 'A big plan x', line: 1 }], links: [url('https://h.example/')] },
    },
    {
      name: 'setext headings: the scanner knows ATX headings only',
      text: 'Plan\n====\n\nSteps\n-----\n',
      scanner: { headings: [], links: [] },
      mdast: { headings: [{ depth: 1, text: 'Plan', line: 1 }, { depth: 2, text: 'Steps', line: 4 }], links: [] },
    },
    {
      name: 'an image: a link for the scanner',
      text: '![diagram](https://img.example/a.png)',
      scanner: { headings: [], links: [url('https://img.example/a.png')] },
      mdast: { headings: [], links: [] },
    },
    {
      name: 'a www literal: a link for mdast',
      text: 'see www.example.com/page now',
      scanner: { headings: [], links: [] },
      mdast: { headings: [], links: [url('http://www.example.com/page')] },
    },
    {
      name: 'raw HTML with a link: a link for the scanner',
      text: 'a <a href="https://html.example/">link</a> here',
      scanner: { headings: [], links: [url('https://html.example/')] },
      mdast: { headings: [], links: [] },
    },
    {
      name: 'indented code: a link for the scanner',
      text: 'text\n\n    [a](https://code.example/)\n',
      scanner: { headings: [], links: [url('https://code.example/', 3)] },
      mdast: { headings: [], links: [] },
    },
    {
      name: 'an HTML block: a link for the scanner',
      text: '<div>\nhttps://div.example/\n</div>\n',
      scanner: { headings: [], links: [url('https://div.example/', 2)] },
      mdast: { headings: [], links: [] },
    },
    {
      name: 'an angle destination with a space: the scanner ends it at the space',
      text: '[a](<https://a.example/x y>)',
      scanner: { headings: [], links: [url('https://a.example/x')] },
      mdast: { headings: [], links: [url('https://a.example/x y')] },
    },
  ];

  for (const row of DIFFERS) {
    it(`differs, as known, on ${row.name}`, () => {
      expect(scanMarkdown(row.text), 'the facts of the scanner').toEqual(row.scanner);
      expect(extractMdastFacts(row.text), 'the facts of mdast').toEqual(row.mdast);
    });
  }
});

describe('withinMdastBounds', () => {
  const quote = (depth: number): string => `${'> '.repeat(depth)}text`;
  const list = (depth: number): string => Array.from({ length: depth }, (_, index) => `${' '.repeat(2 * index)}- item`).join('\n');

  it('accepts ordinary notes: headings, lists, quotes, tables, code, emphasis and links', () => {
    const note = ['# Plan', '', 'Some **bold** and _italic_ text with [a link](https://a.example/).', '', '- one', '  - two', '    - three', '', '> a quote', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', '```', 'snake_case_name * 2', '```'].join('\n');
    expect(withinMdastBounds(note), 'a note of the usual shapes').toBe(true);
    expect(withinMdastBounds(''), 'an empty text').toBe(true);
  });

  it('refuses a text above the size limit and above the number of lines', () => {
    expect(withinMdastBounds('x'.repeat(MDAST_MAX_CHARS)), 'at the size limit').toBe(true);
    expect(withinMdastBounds('x'.repeat(MDAST_MAX_CHARS + 1)), 'above it').toBe(false);
    expect(withinMdastBounds('\n'.repeat(MDAST_MAX_LINES - 1)), 'at the line limit').toBe(true);
    expect(withinMdastBounds('\n'.repeat(MDAST_MAX_LINES)), 'above it').toBe(false);
    expect(withinMdastBounds('a\r\n'.repeat(MDAST_MAX_LINES)), 'lines that end with CR LF count once').toBe(false);
  });

  it('refuses quotes and lists nested above the limit, by markers and by indentation, and accepts them at it', () => {
    expect(withinMdastBounds(quote(MDAST_MAX_NESTING)), 'quote markers at the limit').toBe(true);
    expect(withinMdastBounds(quote(MDAST_MAX_NESTING + 1)), 'one more').toBe(false);
    expect(withinMdastBounds(`${'>'.repeat(MDAST_MAX_NESTING + 1)} text`), 'quote markers without spaces').toBe(false);
    expect(withinMdastBounds(`${'- '.repeat(MDAST_MAX_NESTING)}x`), 'list markers on one line, at the limit').toBe(true);
    expect(withinMdastBounds(`${'- '.repeat(MDAST_MAX_NESTING + 1)}x`), 'one more').toBe(false);
    expect(withinMdastBounds(`${'1. '.repeat(MDAST_MAX_NESTING + 1)}x`), 'numbered markers').toBe(false);
    expect(withinMdastBounds(list(8)), 'a list eight levels deep with two columns each').toBe(true);
    expect(withinMdastBounds(list(MDAST_MAX_NESTING + 1)), 'a list nested above the limit by indentation').toBe(false);
    expect(withinMdastBounds(`${' '.repeat(4 * (MDAST_MAX_NESTING + 1))}- item`), 'an item indented far beyond any nesting').toBe(false);
    expect(withinMdastBounds(`${' '.repeat(40)}code is indented, not nested`), 'indented text that opens no container').toBe(true);
    expect(withinMdastBounds('-not a marker\n1.5 apples\n*text*'), 'a dash, a number and an emphasis that are no list markers').toBe(true);
  });

  it('refuses more quote and list markers in the whole text than an ordinary note has, and accepts them up to the limit', () => {
    const lines = (marker: string, perLine: number, count: number): string => `${marker.repeat(perLine)}a\n`.repeat(count);
    expect(MDAST_MAX_CONTAINER_MARKERS % 8, 'the limit splits into lines of the shapes below').toBe(0);
    expect(withinMdastBounds(lines('- ', 4, MDAST_MAX_CONTAINER_MARKERS / 4)), 'list markers at the limit').toBe(true);
    expect(withinMdastBounds(`${lines('- ', 4, MDAST_MAX_CONTAINER_MARKERS / 4)}- a`), 'one more').toBe(false);
    expect(withinMdastBounds(lines('> ', 8, MDAST_MAX_CONTAINER_MARKERS / 8)), 'quote markers at the limit').toBe(true);
    expect(withinMdastBounds(`${lines('> ', 8, MDAST_MAX_CONTAINER_MARKERS / 8)}> a`), 'one more').toBe(false);
    expect(withinMdastBounds(`${lines('> - ', 2, MDAST_MAX_CONTAINER_MARKERS / 4)}1. a`), 'quote and list markers count together').toBe(false);
    expect(withinMdastBounds(`${lines('- ', 4, MDAST_MAX_CONTAINER_MARKERS / 8)}\n\n${lines('- ', 4, MDAST_MAX_CONTAINER_MARKERS / 8)}- a`), 'a blank line does not start the count again').toBe(false);
    expect(withinMdastBounds(lines('- ', 1, MDAST_MAX_LINES - 1)), 'a list of one item on each line up to the line limit').toBe(true);
    expect(withinMdastBounds('a - - - -\n'.repeat(MDAST_MAX_CONTAINER_MARKERS / 2)), 'dashes after text open no container').toBe(true);
  });

  it('refuses more brackets or backticks between blank lines than a block of ordinary text has', () => {
    const brackets = (count: number): string => `${'[a] '.repeat(Math.floor(count / 2))}${count % 2 === 1 ? '[' : ''}`;
    expect(withinMdastBounds(brackets(MDAST_MAX_BRACKETS_PER_BLOCK)), 'brackets at the limit').toBe(true);
    expect(withinMdastBounds(brackets(MDAST_MAX_BRACKETS_PER_BLOCK + 1)), 'one more').toBe(false);
    expect(withinMdastBounds(`${']\n'.repeat(MDAST_MAX_BRACKETS_PER_BLOCK + 1)}`), 'closing brackets on many lines of one block').toBe(false);
    expect(withinMdastBounds(`${brackets(MDAST_MAX_BRACKETS_PER_BLOCK)}\n\n${brackets(MDAST_MAX_BRACKETS_PER_BLOCK)}`), 'a blank line starts a new block').toBe(true);
    expect(withinMdastBounds('`a '.repeat(MDAST_MAX_BACKTICKS_PER_BLOCK)), 'backticks at the limit').toBe(true);
    expect(withinMdastBounds('`a '.repeat(MDAST_MAX_BACKTICKS_PER_BLOCK + 1)), 'one more').toBe(false);
    expect(withinMdastBounds(`${'`a '.repeat(MDAST_MAX_BACKTICKS_PER_BLOCK)}\n \n${'`a '.repeat(MDAST_MAX_BACKTICKS_PER_BLOCK)}`), 'a line of spaces is blank too').toBe(true);
  });

  it('refuses long runs of emphasis markers, and more markers between blank lines than a paragraph needs', () => {
    expect(withinMdastBounds('*'.repeat(MDAST_MAX_MARKER_RUN)), 'a run at the limit').toBe(true);
    expect(withinMdastBounds('*'.repeat(MDAST_MAX_MARKER_RUN + 1)), 'one more').toBe(false);
    expect(withinMdastBounds('_*~'.repeat(MDAST_MAX_MARKER_RUN)), 'runs of mixed markers count together').toBe(false);
    expect(withinMdastBounds('*a '.repeat(MDAST_MAX_MARKERS_PER_BLOCK)), 'markers at the limit in one block').toBe(true);
    expect(withinMdastBounds('*a '.repeat(MDAST_MAX_MARKERS_PER_BLOCK + 1)), 'one more').toBe(false);
    expect(withinMdastBounds(`${'*a '.repeat(MDAST_MAX_MARKERS_PER_BLOCK)}\n\n${'*a '.repeat(MDAST_MAX_MARKERS_PER_BLOCK)}`), 'a blank line starts a new block').toBe(true);
    expect(withinMdastBounds(`${'*a\n'.repeat(MDAST_MAX_MARKERS_PER_BLOCK + 1)}`), 'markers on many lines of one block').toBe(false);
  });
});

describe('createNoteFactsExtractor', () => {
  it('reads a text within the bounds with mdast and anything else with the line scanner', () => {
    const calls: string[] = [];
    const extract = createNoteFactsExtractor((text) => {
      calls.push(text);
      return { headings: [], links: [] };
    });
    extract('# Plan');
    extract('x'.repeat(MDAST_MAX_CHARS + 1));
    expect(calls, 'mdast read the first text only').toEqual(['# Plan']);
  });

  it('falls back to the scanner when mdast throws, for a text within the bounds', () => {
    const extract = createNoteFactsExtractor(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    expect(extract(`# Plan\n${LINK}`), 'the scanner found the heading and the link').toMatchObject({ headings: [{ text: 'Plan', line: 1 }], links: [{ target: 'https://a.example/', line: 2 }] });
  });
});

describe('extractNoteFacts time', () => {
  /*
   * Above the size limit of mdast, the time grows with the text. Within it, mdast grows faster than the text on some shapes
   * (table rows, list items), which the bounds cap; its times there are measured by `scripts/markdownTimes.mjs`, a manual
   * script, since a ratio of times within the limit does not tell a loaded machine from a slow shape.
   */
  const SIZE = 12_500;
  const small = markdownShapes(SIZE);
  const large = markdownShapes(GROWTH_SIZE_FACTOR * SIZE);
  for (const name of Object.keys(small)) {
    it(`grows in proportion to the text for ${name}, above the size limit of mdast`, async () => {
      const timing = await measureGrowth(extractNoteFacts, small[name] as string, large[name] as string);
      expect(growthProblem(timing), `the time of ${name} at ${String(SIZE)} characters and at ${String(GROWTH_SIZE_FACTOR)} times that`).toBeUndefined();
      expect(extractNoteFacts(small[name] as string).links[0], 'the link of the first line').toMatchObject({ target: 'https://a.example/', line: 1 });
    });
  }

  it('reads with mdast every shape that is within the bounds at the size limit, each under the ceiling', async () => {
    const within = Object.entries(markdownShapes(MDAST_MAX_CHARS)).filter(([, text]) => withinMdastBounds(text));
    expect(within.length, 'most shapes are within the bounds at the size limit').toBeGreaterThan(10);
    for (const [name, text] of within) {
      const took = await fastestRun(() => extractMdastFacts(text), 3);
      expect(took, `mdast took ${String(Math.round(took))} ms for ${name}`).toBeLessThan(TIME_CEILING_MS);
    }
  });
});

describe('extractNoteFacts on crafted text', () => {
  for (const [name, text] of Object.entries(CRAFTED)) {
    it(`does not throw on ${name}, answers under the ceiling and still finds the link and the line numbers`, async () => {
      const took = await fastestRun(() => extractNoteFacts(text), 3);
      expect(took, `${name} took ${String(Math.round(took))} ms`).toBeLessThan(TIME_CEILING_MS);
      expect(extractNoteFacts(text).links.map((link) => [link.target, link.line]), 'the link of the first lines').toEqual([['https://a.example/', 1]]);
    });
  }

  it('does not use mdast for any of them: each is outside a bound', () => {
    for (const [name, text] of Object.entries(CRAFTED)) expect(withinMdastBounds(text), name).toBe(false);
  });

  it('still reads an ordinary note with mdast, setext headings included', () => {
    expect(extractNoteFacts('Title\n=====\n\nbody').headings.map((heading) => heading.text), 'a setext heading is mdast-only').toEqual(['Title']);
  });
});
