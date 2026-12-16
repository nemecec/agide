import { describe, expect, it } from 'vitest';
import { buildWindowTitle } from './windowTitle';

const BASE = 'Work · Agide';

const code = (point: number): string => String.fromCodePoint(point);
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
const hex = (point: number): string => `U+${point.toString(16).toUpperCase().padStart(4, '0')}`;
/** Test cases named by code point. */
const named = (points: number[]): [string, number][] => points.map((point) => [hex(point), point]);

describe('buildWindowTitle: joining', () => {
  it('puts the node, its parent folder and the base in that order', () => {
    expect(buildWindowTitle({ base: BASE, node: { title: 'Fix login', parentTitle: 'Billing' } }), 'the three parts').toBe('Fix login · Billing · Work · Agide');
  });

  it('is the base alone without a node', () => {
    expect(buildWindowTitle({ base: BASE }), 'a profile without a focused node').toBe('Work · Agide');
    expect(buildWindowTitle({ base: 'Agide' }), 'no profile and no focused node').toBe('Agide');
  });

  it('leaves out the parent of a node at the top level', () => {
    expect(buildWindowTitle({ base: BASE, node: { title: 'Fix login' } }), 'a missing parent title').toBe('Fix login · Work · Agide');
    expect(buildWindowTitle({ base: BASE, node: { title: 'Fix login', parentTitle: undefined } }), 'an undefined parent title').toBe('Fix login · Work · Agide');
  });

  it('puts the node before the plain base when there is no profile', () => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: 'Fix login', parentTitle: 'Billing' } }), 'node, parent and the app name').toBe('Fix login · Billing · Agide');
  });

  it('leaves out a part that is empty after cleaning', () => {
    expect(buildWindowTitle({ base: BASE, node: { title: 'Fix login', parentTitle: ' \u200B\u0007 ' } }), 'a parent made of invisible characters').toBe('Fix login · Work · Agide');
    expect(buildWindowTitle({ base: BASE, node: { title: '\u202E', parentTitle: 'Billing' } }), 'a node title made of one bidi control').toBe('Billing · Work · Agide');
    expect(buildWindowTitle({ base: BASE, node: { title: '', parentTitle: '' } }), 'two empty parts').toBe('Work · Agide');
  });

  it('leaves letters, accents, other scripts and emoji as they are', () => {
    expect(buildWindowTitle({ base: BASE, node: { title: 'Žaneta ülesanne 日本語 \u{1F680}' } }), 'non-ASCII text').toBe('Žaneta ülesanne 日本語 \u{1F680} · Work · Agide');
  });
});

describe('buildWindowTitle: control characters', () => {
  const nodeTitle = (title: string): string => buildWindowTitle({ base: 'Agide', node: { title } });

  it.each(named([0x00, 0x01, 0x07, 0x08, 0x0e, 0x1b, 0x1c, 0x1f]))('removes the C0 control character %s', (label, point) => {
    expect(nodeTitle(`ab${code(point)}cd`), `${label} inside a word`).toBe('abcd · Agide');
  });

  it('removes DEL', () => {
    expect(nodeTitle('ab\u007Fcd'), 'U+007F inside a word').toBe('abcd · Agide');
  });

  it.each(named([0x80, 0x86, 0x9b, 0x9f]))('removes the C1 control character %s', (label, point) => {
    expect(nodeTitle(`ab${code(point)}cd`), `${label} inside a word`).toBe('abcd · Agide');
  });

  it('turns tabs and line breaks into a space so that words do not run together', () => {
    expect(nodeTitle('one\ttwo\nthree\r\nfour\u000bfive\u000csix\u0085seven'), 'tab, LF, CRLF, VT, FF and NEL').toBe('one two three four five six seven · Agide');
    expect(nodeTitle('one\u2028two\u2029three'), 'line and paragraph separators').toBe('one two three · Agide');
  });

  it('cleans the base too', () => {
    expect(buildWindowTitle({ base: 'Wo\u0007rk\u202E · Agide' }), 'a control and a bidi character in the base').toBe('Work · Agide');
  });
});

describe('buildWindowTitle: direction and zero-width characters', () => {
  it.each(named([...range(0x202a, 0x202e), ...range(0x2066, 0x2069), 0x200e, 0x200f]))('removes the bidi control %s', (label, point) => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: `ab${code(point)}cd` } }), `${label} inside a word`).toBe('abcd · Agide');
  });

  it.each(named([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]))('removes the zero-width character %s', (label, point) => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: `ab${code(point)}cd` } }), `${label} inside a word`).toBe('abcd · Agide');
  });

  it('removes them from the parent title as well', () => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: 'leaf', parentTitle: 'pa\u202Er\u200Bent' } }), 'bidi and zero-width characters in the parent').toBe('leaf · parent · Agide');
  });

  it('removes other format characters, such as a soft hyphen', () => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: 'ab\u00ADcd' } }), 'U+00AD inside a word').toBe('abcd · Agide');
  });
});

describe('buildWindowTitle: whitespace', () => {
  it('collapses runs to one space and trims both ends', () => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: '  Fix   login \u00A0\u3000 today  ', parentTitle: '\u00A0Bill\u2003ing\u00A0' } }), 'spaces, no-break and ideographic spaces').toBe('Fix login today · Bill ing · Agide');
  });

  it('removes invisible characters before it collapses, so they leave no double space', () => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: 'a \u200B b' } }), 'a zero-width space between two spaces').toBe('a b · Agide');
  });
});

describe('buildWindowTitle: length', () => {
  const nodeTitle = (title: string): string => buildWindowTitle({ base: 'Agide', node: { title } }).replace(' · Agide', '');

  it('keeps a part of 80 characters whole', () => {
    expect(nodeTitle('a'.repeat(80)), 'exactly 80 characters').toBe('a'.repeat(80));
  });

  it('cuts a longer part to 80 characters, the ellipsis included', () => {
    const cut = nodeTitle('a'.repeat(81));
    expect(cut, 'the cut part').toBe(`${'a'.repeat(79)}…`);
    expect(Array.from(cut), 'the cut part is 80 characters long').toHaveLength(80);
    expect(nodeTitle('a'.repeat(5000)), 'a very long part').toBe(`${'a'.repeat(79)}…`);
  });

  it('cuts the parent title the same way', () => {
    expect(buildWindowTitle({ base: 'Agide', node: { title: 'leaf', parentTitle: 'b'.repeat(120) } }), 'a long parent title').toBe(`leaf · ${'b'.repeat(79)}… · Agide`);
  });

  it('does not leave a space in front of the ellipsis', () => {
    expect(nodeTitle(`${'a'.repeat(78)} bcdef`), 'a cut right after a space').toBe(`${'a'.repeat(78)}…`);
  });

  it('does not cut inside a character outside the basic plane', () => {
    const emoji = '\u{1F680}';
    expect(nodeTitle(emoji.repeat(80)), '80 emoji fit').toBe(emoji.repeat(80));
    expect(nodeTitle(emoji.repeat(81)), '81 emoji are cut after 79 whole ones').toBe(`${emoji.repeat(79)}…`);
  });

  it('counts the characters that are left after cleaning', () => {
    expect(nodeTitle(`${'a'.repeat(40)}${'\u200B'.repeat(200)}${'b'.repeat(40)}`), 'invisible characters do not use up the limit').toBe(`${'a'.repeat(40)}${'b'.repeat(40)}`);
  });

  it('does not cut the base', () => {
    const base = `${'p'.repeat(200)} · Agide`;
    expect(buildWindowTitle({ base }), 'a long profile name').toBe(base);
    expect(buildWindowTitle({ base, node: { title: 'leaf' } }), 'a long profile name behind a node').toBe(`leaf · ${base}`);
  });
});

describe('buildWindowTitle: characters that hide text or imitate the separator', () => {
  const nodeTitle = (title: string): string => buildWindowTitle({ base: 'Agide', node: { title } });

  it('removes a lone surrogate and keeps a pair', () => {
    expect(nodeTitle('ab\uD800cd'), 'a lone high surrogate').toBe('abcd · Agide');
    expect(nodeTitle('ab\uDC00cd'), 'a lone low surrogate').toBe('abcd · Agide');
    expect(nodeTitle('go \u{1F680}'), 'a surrogate pair of an emoji').toBe('go \u{1F680} · Agide');
  });

  it.each(named([0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xffa0]))('removes the character %s that draws nothing', (label, point) => {
    expect(nodeTitle(`ab${code(point)}cd`), `${label} inside a word`).toBe('abcd · Agide');
    expect(nodeTitle(code(point)), `a title made of ${label} alone leaves no part`).toBe('Agide');
  });

  it.each(['\u00b7', '\u2022', '\u2027', '\u2219', '\u22c5', '\u30fb', '\uff65'])('replaces the separator look-alike %s inside a part', (dot) => {
    expect(nodeTitle(`Invoice ${dot} ClientB`), 'the look-alike does not start a new part').toBe('Invoice - ClientB · Agide');
    expect(buildWindowTitle({ base: BASE, node: { title: 'Fix', parentTitle: `A${dot}B` } }), 'the same in the parent title').toBe('Fix · A-B · Work · Agide');
  });

  it('keeps the separator of the base', () => {
    expect(buildWindowTitle({ base: BASE, node: { title: 'Fix' } }), 'the base keeps its own middle dot').toBe('Fix · Work · Agide');
  });
});
