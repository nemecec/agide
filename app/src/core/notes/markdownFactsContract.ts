import { describe, expect, it } from 'vitest';
import type { ExtractMarkdownFacts } from './markdown';

/**
 * What every extraction of Markdown facts shows (0044 section 4.10). The line scanner of the in-memory service and the
 * mdast extraction of w-notes both run it. ATX headings only; indented code and setext headings are outside the contract.
 */
export function describeMarkdownFactsContract(name: string, extract: ExtractMarkdownFacts): void {
  describe(`${name} (Markdown facts contract)`, () => {
    it('lists ATX headings with depth, text and line', () => {
      const facts = extract('# Plan\n\ntext\n\n## Step one ##\n####### not a heading\n#hashtag\n');
      expect(facts.headings, 'headings of depth one and two, with their lines').toEqual([
        { depth: 1, text: 'Plan', line: 1 },
        { depth: 2, text: 'Step one', line: 5 },
      ]);
    });

    it('leaves out headings and links inside code fences and code spans', () => {
      const facts = extract('```md\n# not a heading\n[x](https://fenced.example/)\n```\n\n~~~\nhttps://tilde.example/\n~~~\n\nUse `[y](https://span.example/)` here\n# After\n');
      expect(facts.headings.map((heading) => heading.text), 'only the heading after the fences').toEqual(['After']);
      expect(facts.links, 'no link inside code').toEqual([]);
    });

    it('takes inline links, angle links and bare URLs of http and https, with their lines, in document order', () => {
      const facts = extract('See [docs](https://a.example/x?y=1 "title") and <https://b.example/>.\nPlain https://c.example/path, then http://d.example.\n');
      expect(facts.links, 'four web links in order').toEqual([
        { targetKind: 'url', target: 'https://a.example/x?y=1', line: 1, taskLine: false },
        { targetKind: 'url', target: 'https://b.example/', line: 1, taskLine: false },
        { targetKind: 'url', target: 'https://c.example/path', line: 2, taskLine: false },
        { targetKind: 'url', target: 'http://d.example', line: 2, taskLine: false },
      ]);
    });

    it('takes agide links to tasks, notes, nodes and items', () => {
      const facts = extract('[t](agide:task/abc-1) [n](agide:note/n_2)\n[x](agide:node/node1) [i](agide:item/i9)\n');
      expect(facts.links.map((link) => [link.targetKind, link.target, link.line]), 'one link of each kind').toEqual([
        ['task', 'abc-1', 1],
        ['note', 'n_2', 1],
        ['node', 'node1', 2],
        ['item', 'i9', 2],
      ]);
    });

    it('ignores schemes that do not act and agide links that are not well formed', () => {
      const facts = extract('[a](javascript:alert(1)) [b](file:///etc/passwd) [c](command:run) [d](mailto:x@y.z) [e](agide:other/x) [f](agide:task/) [g](/relative)\n');
      expect(facts.links, 'none of them is a link of a note').toEqual([]);
    });

    it('marks the agide task link of a checkbox item as a task line, and no other link', () => {
      const facts = extract('- [ ] [Write it](agide:task/t1)\n- [x] done [Docs](https://a.example/) [T](agide:task/t2)\n- plain [T](agide:task/t3)\n1. [ ] numbered [N](agide:note/n1)\n');
      expect(facts.links.map((link) => [link.target, link.taskLine]), 'task lines are checkbox items with a task link').toEqual([
        ['t1', true],
        ['https://a.example/', false],
        ['t2', true],
        ['t3', false],
        ['n1', false],
      ]);
    });

    it('counts a line break of any kind and gives an empty text no facts', () => {
      expect(extract('# A\r\n[l](https://a.example/)\r\n').links[0]?.line, 'CRLF').toBe(2);
      expect(extract(''), 'empty text').toEqual({ headings: [], links: [] });
    });
  });
}
