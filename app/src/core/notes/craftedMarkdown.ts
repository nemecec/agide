/**
 * Markdown that makes mdast slow, deep or overflowing, for the tests of the extraction and of the services that call it.
 */

/** Each text carries a link on its first line, so the facts show that a reader ran and which line numbers it kept. */
export const LINK = '[l](https://a.example/)';
export const CRAFTED: Readonly<Record<string, string>> = {
  'a long run of alternating emphasis markers': `${LINK}\n${'*_'.repeat(10_000)}`,
  'a long run of one marker': `${LINK}\n${'*'.repeat(20_000)}`,
  'many unmatched emphasis markers with text': `${LINK}\n${'*a '.repeat(6_000)}`,
  'quotes nested thousands deep': `${LINK}\n${'>'.repeat(5_000)}`,
  'quotes nested deep on many lines': `${LINK}\n${Array.from({ length: 300 }, (_, index) => `${'>'.repeat(20 + (index % 40))} x`).join('\n')}`,
  'a list nested a hundred levels deep': `${LINK}\n${Array.from({ length: 100 }, (_, index) => `${' '.repeat(2 * index)}- item`).join('\n')}`,
  'list markers repeated on one line': `${LINK}\n${'- '.repeat(2_000)}x`,
  'many lines of setext headings': `${LINK}\n${'a\n===\n'.repeat(2_000)}`,
  'a run of link starts': `${LINK}\n${'[a]('.repeat(7_475)}`,
  'a run of reference starts': `${LINK}\n${'[a]['.repeat(7_475)}`,
  'a run of link definitions after a paragraph': `${LINK}\ntext\n${'[a]:'.repeat(7_470)}`,
  'backtick runs of growing length': `${LINK}\n${Array.from({ length: 243 }, (_, index) => `${'`'.repeat(index + 1)}a`).join('')}`,
};
