import { describe, expect, it } from 'vitest';
import { noteLinkTarget, scanMarkdown, titleFromFacts } from './markdown';
import { describeMarkdownFactsContract } from './markdownFactsContract';
import { NOTE_TITLE_MAX } from './types';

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
});
