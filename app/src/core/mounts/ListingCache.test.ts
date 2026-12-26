import { describe, expect, it } from 'vitest';
import { ListingCache } from './ListingCache';
import type { MountEntry } from './types';

const file = (name: string): MountEntry => ({ name, path: name, type: 'file', hidden: false });
const names = (cache: ListingCache, mountId: string, directory: string): string[] | undefined => {
  const held = cache.get(mountId, directory);
  return held === undefined ? undefined : [...held.keys()];
};

describe('ListingCache', () => {
  it('keeps the same directory of two mounts apart, and clears one without the other', () => {
    const cache = new ListingCache();
    cache.set('m1', 'docs', [file('one.md')]);
    cache.set('m2', 'docs', [file('two.md')]);
    expect(names(cache, 'm1', 'docs'), 'the directory of the first mount').toEqual(['one.md']);
    expect(names(cache, 'm2', 'docs'), 'the directory of the second mount').toEqual(['two.md']);
    expect(cache.has('m3', 'docs'), 'a mount that was never listed').toBe(false);
    cache.clear('m1');
    expect(cache.directories('m1'), 'the first mount is forgotten').toEqual([]);
    expect(names(cache, 'm2', 'docs'), 'the second mount is kept').toEqual(['two.md']);
  });

  it('drops a directory with everything below it, and keeps a directory whose name starts with the same letters', () => {
    const cache = new ListingCache();
    for (const directory of ['', 'a', 'a/b', 'ab', 'ab/c']) cache.set('m1', directory, []);
    cache.set('m2', 'a', []);
    cache.drop('m1', 'a');
    expect(cache.directories('m1'), 'a and a/b are gone').toEqual(['', 'ab', 'ab/c']);
    expect(cache.directories('m2'), 'the other mount is untouched').toEqual(['a']);
    cache.drop('m1', '');
    expect(cache.directories('m1'), 'the root takes everything').toEqual([]);
  });
});
