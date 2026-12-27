import { describe, expect, it } from 'vitest';
import { noteLinkTarget, scanMarkdown, titleFromFacts } from './markdown';
import { describeMarkdownFactsContract } from './markdownFactsContract';
import { markdownShapes } from './markdownShapes';
import { fastestRun, GROWTH_FLOOR_MS, GROWTH_RUNS, GROWTH_SIZE_FACTOR, growthProblem, measureGrowth, TIME_CEILING_MS } from './timeGrowth';
import { NOTE_BODY_MAX, NOTE_TITLE_MAX, type NoteLinkKind } from './types';

describeMarkdownFactsContract('scanMarkdown', scanMarkdown);

describe('noteLinkTarget', () => {
  it('accepts agide ids and web URLs and refuses every other destination', () => {
    expect(noteLinkTarget('agide:task/x-1'), 'a task link').toEqual({ targetKind: 'task', target: 'x-1' });
    expect(noteLinkTarget('https://a.example/?q=1#f'), 'a web URL keeps its query and fragment').toEqual({ targetKind: 'url', target: 'https://a.example/?q=1#f' });
    expect(noteLinkTarget('agide:task/a b'), 'a space in an id').toBeUndefined();
    expect(noteLinkTarget('agide:task/../x'), 'a path in an id').toBeUndefined();
    expect(noteLinkTarget(`https://a.example/${'x'.repeat(2100)}`), 'a destination above the link limit').toBeUndefined();
    expect(noteLinkTarget('ftp://a.example/'), 'another scheme').toBeUndefined();
    expect(noteLinkTarget('not a url'), 'text that is no URL').toBeUndefined();
  });

  /** The answer of the URL parser, as `noteLinkTarget` gave it before it looked at the scheme first. */
  const parsed = (destination: string): ReturnType<typeof noteLinkTarget> => {
    const agide = /^agide:(task|note|node|item)\/([A-Za-z0-9_-]{1,128})$/.exec(destination);
    if (agide) return { targetKind: agide[1] as NoteLinkKind, target: agide[2] as string };
    if (destination.length > 2048) return undefined;
    try {
      const url = new URL(destination);
      return url.protocol === 'http:' || url.protocol === 'https:' ? { targetKind: 'url', target: destination } : undefined;
    } catch {
      return undefined;
    }
  };
  const DESTINATIONS: readonly (readonly [string, string])[] = [
    ['a web URL', 'https://a.example/?q=1#f'],
    ['an http URL without a path', 'http://a.example'],
    ['a scheme in capitals', 'HTTP://A.EXAMPLE/'],
    ['a scheme in mixed case', 'HtTpS://a.example/'],
    ['a scheme without slashes', 'https:a.example'],
    ['one slash', 'http:/a.example'],
    ['a leading space', ' https://a.example/'],
    ['a leading tab and line break', '\t\nhttps://a.example/'],
    ['a leading control character', '\u0001https://a.example/'],
    ['a tab inside the scheme', 'ht\ttps://a.example/'],
    ['a line break inside the scheme', 'h\nttp://a.example/'],
    ['a space inside the host', 'https://exa mple.example/'],
    ['a space in the path', 'https://a.example/x y'],
    ['angle brackets around a URL', '<https://a.example/>'],
    ['an empty host', 'http://:/'],
    ['no host at all', 'http://'],
    ['the scheme alone', 'https:'],
    ['the scheme name without a colon', 'https'],
    ['a longer scheme', 'httpx://a.example/'],
    ['a scheme that ends in s twice', 'httpss://a.example/'],
    ['a digit before the scheme', '1http://a.example/'],
    ['a plus before the scheme', '+http://a.example/'],
    ['a full-width letter in the scheme', 'ｈttps://a.example/'],
    ['a host of other letters', 'https://例え.example/'],
    ['ftp', 'ftp://a.example/'],
    ['mailto', 'mailto:someone'],
    ['javascript', 'javascript:void(0)'],
    ['file', 'file:///tmp/x'],
    ['a command', 'command:workbench.action.quit'],
    ['a one-letter scheme', 'h:'],
    ['a single letter', 'h'],
    ['a relative path', 'docs/plan.md'],
    ['a path with a colon after a slash', 'a/b:c'],
    ['a path from the root', '/notes/plan.md'],
    ['a path from here', './plan.md'],
    ['a path up', '../plan.md'],
    ['a fragment', '#section'],
    ['a query', '?q=1'],
    ['empty', ''],
    ['a space', ' '],
    ['an agide link', 'agide:note/n-1'],
    ['an agide link with a space', 'agide:note/a b'],
    ['a web URL above the link limit', `https://a.example/${'x'.repeat(2100)}`],
  ];

  it('gives the answer of the URL parser for every kind of destination', () => {
    for (const [name, destination] of DESTINATIONS) expect(noteLinkTarget(destination), name).toEqual(parsed(destination));
    expect(DESTINATIONS.filter(([, destination]) => noteLinkTarget(destination) !== undefined).length, 'the table holds destinations of both answers').toBeGreaterThan(8);
  });

  it('refuses destinations that are no URL at about the cost of destinations with a scheme', async () => {
    const count = Math.floor(NOTE_BODY_MAX / '[a](h:)'.length);
    const refused = '[a](h)'.repeat(count);
    const schemed = '[a](h:)'.repeat(count);
    let refusedMs = Number.POSITIVE_INFINITY;
    let schemedMs = Number.POSITIVE_INFINITY;
    for (let run = 0; run < GROWTH_RUNS; run += 1) {
      refusedMs = Math.min(refusedMs, await fastestRun(() => scanMarkdown(refused), 1));
      schemedMs = Math.min(schemedMs, await fastestRun(() => scanMarkdown(schemed), 1));
    }
    const times = `${String(Math.round(refusedMs))} ms against ${String(Math.round(schemedMs))} ms`;
    expect(refusedMs, `a destination that is no URL costs about what one with a scheme costs (${times})`).toBeLessThan(Math.max(2 * schemedMs, GROWTH_FLOOR_MS));
    expect(refusedMs, `and stays under the ceiling (${times})`).toBeLessThan(TIME_CEILING_MS);
  });
});

describe('titleFromFacts', () => {
  it('takes the first heading with text, cut to the title limit', () => {
    expect(titleFromFacts(scanMarkdown('intro\n#\n## Second\n# Third')), 'an empty heading is skipped').toBe('Second');
    expect(titleFromFacts(scanMarkdown('no heading here')), 'no heading').toBeUndefined();
    expect(titleFromFacts(scanMarkdown(`# ${'x'.repeat(NOTE_TITLE_MAX + 50)}`))?.length, 'a long heading').toBe(NOTE_TITLE_MAX);
  });
});

describe('scanMarkdown on shapes outside the contract', () => {
  it('trims trailing punctuation and an unbalanced bracket from a bare URL, and keeps a balanced one', () => {
    const urls = (text: string): string[] => scanMarkdown(text).links.map((link) => link.target);
    expect(urls('(see https://a.example/x).'), 'a closing bracket of the sentence').toEqual(['https://a.example/x']);
    expect(urls('https://en.example/wiki/Foo_(bar)'), 'a balanced bracket belongs to the URL').toEqual(['https://en.example/wiki/Foo_(bar)']);
    expect(urls('Is it https://a.example/q?'), 'a question mark').toEqual(['https://a.example/q']);
  });

  it('ends a fence only with the same character and at least as many marks', () => {
    const facts = scanMarkdown('````\n```\n# inside\n````\n# outside\n');
    expect(facts.headings.map((heading) => heading.text), 'a shorter fence inside does not close the block').toEqual(['outside']);
  });

  it('closes a code span only with a backtick run of its own length, and leaves an unclosed run as text', () => {
    const urls = (text: string): string[] => scanMarkdown(text).links.map((link) => link.target);
    expect(urls('``a ` [x](https://in.example/) `` and [y](https://out.example/)'), 'a single backtick inside a double span').toEqual(['https://out.example/']);
    expect(urls('`` [x](https://open.example/)'), 'a run without a closing run hides nothing').toEqual(['https://open.example/']);
  });

  it('takes the text of a heading without its closing sequence, and keeps hashes that belong to the text', () => {
    const texts = (text: string): string[] => scanMarkdown(text).headings.map((heading) => heading.text);
    expect(texts('# Plan  ##  \n## C#\n### a #b\n#\n# #'), 'closing sequences after a space only').toEqual(['Plan', 'C#', 'a #b', '', '#']);
    expect(texts(`#  ${' '.repeat(40)}a${' '.repeat(40)}b #`), 'spaces inside the text').toEqual([`a${' '.repeat(40)}b`]);
    expect(texts('    # code\n   # three spaces\n\t# tab'), 'up to three spaces of indentation, no tab').toEqual(['three spaces']);
  });

  it('finds a link at any column of a long line', () => {
    const facts = scanMarkdown(`${'word '.repeat(20_000)}[the task](agide:task/t-late) and https://late.example/x.`);
    expect(facts.links.map((link) => link.target), 'the links at the end of a line of a hundred thousand characters').toEqual(['t-late', 'https://late.example/x']);
  });

  it('reads a note of one line of link pieces up to the size of a note', () => {
    const last = '[t](agide:task/t-end)';
    const text = `${'[a](h)'.repeat(Math.floor((NOTE_BODY_MAX - last.length) / 6))}${last}`;
    expect(scanMarkdown(text).links.map((link) => link.target), 'the link at the end, without running out of stack').toEqual(['t-end']);
  });
});

describe('scanMarkdown time', () => {
  const SIZE = 50_000;
  const small = markdownShapes(SIZE);
  const large = markdownShapes(GROWTH_SIZE_FACTOR * SIZE);

  for (const name of Object.keys(small)) {
    it(`grows in proportion to the text for ${name}`, async () => {
      const timing = await measureGrowth(scanMarkdown, small[name] as string, large[name] as string);
      expect(growthProblem(timing), `the time of ${name} at ${String(SIZE)} characters and at ${String(GROWTH_SIZE_FACTOR)} times that`).toBeUndefined();
      expect(scanMarkdown(small[name] as string).links[0], 'the link of the first line').toMatchObject({ target: 'https://a.example/', line: 1 });
    });
  }
});

it('finds task links with escaped brackets late in a note', () => {
  const prefix = 'paragraph\n'.repeat(10000);
  expect(scanMarkdown(prefix + String.raw`- [ ] [fix \[x\] text](agide:task/t)`).links).toEqual([{ targetKind: 'task', target: 't', line: 10001, taskLine: true }]);
  expect(scanMarkdown(String.raw`\[not a link](agide:task/t)`).links).toEqual([]);
  expect(scanMarkdown(String.raw`\\[a](agide:task/t)`).links).toHaveLength(1);
});
