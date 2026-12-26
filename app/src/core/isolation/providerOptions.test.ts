import { describe, expect, it } from 'vitest';
import { parseIsolationOptions, readIsolationOptions } from './providerOptions';

const FULL = { srtBinary: '/opt/srt', dockerBinary: '/opt/docker', containerImage: 'agide-claude:1', extraWritePaths: ['/w/cache'], extraDenyRead: ['/w/private'] };

describe('parseIsolationOptions', () => {
  it('reads every option, without the spaces around a program or an image, and nothing as no options', () => {
    expect(parseIsolationOptions(FULL), 'every option').toEqual({ options: FULL, invalid: [] });
    expect(readIsolationOptions({ srtBinary: ' /opt/srt ', dockerBinary: '\t/opt/docker', containerImage: 'agide-claude:1\n' }), 'without the spaces').toEqual({ srtBinary: '/opt/srt', dockerBinary: '/opt/docker', containerImage: 'agide-claude:1' });
    for (const nothing of [undefined, null, {}]) expect(parseIsolationOptions(nothing), String(nothing)).toEqual({ options: {}, invalid: [] });
  });

  /** A relative path has no place of its own: the app and a session start in different directories. */
  it.each([
    ['a relative directory to write', { extraWritePaths: ['cache'] }, { extraWritePaths: [] }, ['extraWritePaths: "cache"']],
    ['a denial of a home directory by its short name', { extraDenyRead: ['/w/a', '~/.kube', '/w/b'] }, { extraDenyRead: ['/w/a', '/w/b'] }, ['extraDenyRead: "~/.kube"']],
    ['a program without a name', { srtBinary: '  ' }, {}, ['srtBinary: "  "']],
    ['a list that is a text', { extraDenyRead: '/w/a' }, {}, ['extraDenyRead: "/w/a"']],
    ['an option that does not exist', { extraDenyReads: ['/w/a'] }, {}, ['extraDenyReads: ["/w/a"]']],
  ])('keeps every other entry in force beside %s, and names the entry', (_what, value, valid, invalid) => {
    expect(parseIsolationOptions({ ...FULL, ...value }), 'the denials and the other options hold').toEqual({ options: { ...Object.fromEntries(Object.entries(FULL).filter(([key]) => !(key in value))), ...valid }, invalid });
  });

  it('keeps every denial of a list above the limit in force and names the list', () => {
    const extraDenyRead = Array.from({ length: 65 }, (_, index) => `/w/${index}`);
    expect(parseIsolationOptions({ extraDenyRead }), 'the denials and the list').toEqual({ options: { extraDenyRead }, invalid: ['extraDenyRead, which holds more than 64 entries'] });
  });

  it('names a value that is no set of options', () => {
    for (const value of [['/w'], '/w', 3]) expect(parseIsolationOptions(value).invalid, JSON.stringify(value)).toHaveLength(1);
  });
});
