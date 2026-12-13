import { expect, it } from 'vitest';
import { extractRefs, parseRef } from './extractRefs';

const key = 'DEMO-' + 27;
const url = 'https://desk.atlassian.net/browse/' + key;
const pr = { kind: 'pr', key: 'team.one-2/r_e.po#42' };
const short = 'Team.One-2/R_e.po#42';
const link = 'https://github.com/Team.One-2/R_e.po/pull/42';

it('extracts whole Jira keys in appearance order and applies project and noise filters', () => {
  expect(extractRefs('(' + key + '), ' + short + ' and ' + url)).toEqual([{ kind: 'jira', key }, pr]);
  for (const text of ['a' + key, key + 'x', key + '000000', key.toLowerCase(), 'X-' + 1, 'ABCDEFGHIJK-' + 1]) {
    expect(extractRefs(text), text).toEqual([]);
  }
  for (const prefix of ['UTF', 'ISO', 'SHA', 'CVE', 'RFC', 'HTTP']) {
    expect(extractRefs(prefix + '-32')).toEqual([]);
  }
  expect(extractRefs(url, ['ELSE'])).toEqual([]);
  expect(extractRefs(key, ['demo'])).toEqual([{ kind: 'jira', key }]);
});

it('recognises each pull request spelling and refuses malformed tokens', () => {
  for (const text of [short, link]) expect(extractRefs('See (' + text + ').')).toEqual([pr]);
  for (const text of ['bad@owner/r#42', 'bad*owner/r#42', 'https://github.com/a!b/r/pull/42', short + '00000000',
    'x'.repeat(101) + '/r#1', 'a/' + 'r'.repeat(101) + '#1', 'a/b/c#1', 'https://else.invalid/a/r/pull/4']) {
    expect(extractRefs(text), text).toEqual([]);
  }
});

it('parses the complete filter value and normalises lookups', () => {
  for (const text of [key, key.toLowerCase(), url]) expect(parseRef(' ' + text + ' ')).toEqual({ kind: 'jira', key });
  const explicit = 'RFC-' + 42;
  expect(parseRef(explicit)).toEqual({ kind: 'jira', key: explicit });
  for (const text of [short, link]) expect(parseRef(text)).toEqual(pr);
  for (const text of ['see ' + short, url + '/extra', key + '.', 'wrong ' + key, '']) expect(parseRef(text)).toBeUndefined();
});

it('scans a megabyte of repeated prefixes and path separators', () => {
  for (const prefix of ['AAAA-', 'a/']) expect(extractRefs(prefix.repeat(Math.ceil(1048576 / prefix.length)) + ' ' + short)).toEqual([pr]);
});

it('recognises a reference in inline Markdown', () => {
  for (const text of ['`' + short + '`', '**' + link + '**']) expect(extractRefs(text)).toEqual([pr]);
});

it('normalises pull request and Jira browse URLs with suffixes', () => {
  for (const suffix of ['?diff=split', '#discussion_r42', '/files', '/commits/abc123']) {
    expect(extractRefs('Review ' + link + suffix), 'extracts the pull request with ' + suffix).toEqual([pr]);
    expect(parseRef(link + suffix), 'parses the filter with ' + suffix).toEqual(pr);
  }
  for (const suffix of ['/pulls', '/issues/5']) {
    const other = 'https://github.com/o/r' + suffix;
    expect(extractRefs(other), 'excludes other GitHub pages').toEqual([]);
    expect(parseRef(other), 'rejects other GitHub pages in a filter').toBeUndefined();
  }
  const browse = url + '?focusedCommentId=3';
  expect(parseRef(browse), 'normalises the browse filter').toEqual({ kind: 'jira', key });
  expect(extractRefs(browse), 'extracts the browse link').toEqual([{ kind: 'jira', key }]);
  expect(extractRefs('word_' + key), 'underscore belongs to the preceding word').toEqual([]);
});
