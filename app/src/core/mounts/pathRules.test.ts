import { describe, expect, it } from 'vitest';
import { isHiddenName, joinMountPath, lexicalRefusal, mountPathSegments } from './pathRules';

describe('isHiddenName', () => {
  it('hides names that start with a dot and the fixed list', () => {
    for (const name of ['.env', '.git', '.hidden', 'node_modules', '.DS_Store']) expect(isHiddenName(name), name).toBe(true);
    for (const name of ['notes.md', 'git', 'env.', 'my.node_modules', 'Node_Modules']) expect(isHiddenName(name), name).toBe(false);
  });
});

describe('mountPathSegments', () => {
  it('normalizes a relative path and drops empty and current-directory components', () => {
    expect(mountPathSegments('a/b'), 'two components').toEqual({ ok: true, segments: ['a', 'b'] });
    expect(mountPathSegments(''), 'the root').toEqual({ ok: true, segments: [] });
    expect(mountPathSegments('./a//b/'), 'dots and slashes').toEqual({ ok: true, segments: ['a', 'b'] });
    expect(mountPathSegments('a/../b'), 'a parent that stays inside').toEqual({ ok: true, segments: ['b'] });
    expect(mountPathSegments('a/b/../..'), 'back to the root').toEqual({ ok: true, segments: [] });
  });

  it('refuses absolute paths, paths above the root and paths with a NUL byte', () => {
    expect(mountPathSegments('/etc/passwd'), 'absolute').toEqual({ ok: false, reason: 'absolute' });
    expect(mountPathSegments('../x'), 'above the root').toEqual({ ok: false, reason: 'escapes' });
    expect(mountPathSegments('a/../../x'), 'above the root after a step down').toEqual({ ok: false, reason: 'escapes' });
    expect(mountPathSegments('a\u0000b'), 'a NUL byte').toEqual({ ok: false, reason: 'escapes' });
  });
});

describe('lexicalRefusal', () => {
  it('checks the requested path only: absolute, escapes, and hidden components while hidden files are off', () => {
    expect(lexicalRefusal('docs/a.md', false), 'a visible path').toBeUndefined();
    expect(lexicalRefusal('/x', false), 'absolute').toBe('absolute');
    expect(lexicalRefusal('../x', true), 'escapes, whatever the hidden setting').toBe('escapes');
    expect(lexicalRefusal('docs/.env', false), 'a hidden file').toBe('hidden');
    expect(lexicalRefusal('.git/config', false), 'below a hidden directory').toBe('hidden');
    expect(lexicalRefusal('docs/.env', true), 'hidden files shown').toBeUndefined();
    expect(lexicalRefusal('a/.hidden/../b', false), 'a hidden component that normalization removes').toBeUndefined();
  });
});

describe('joinMountPath', () => {
  it('joins a directory and a name with one slash', () => {
    expect(joinMountPath('', 'a'), 'from the root').toBe('a');
    expect(joinMountPath('docs', 'a.md'), 'below a directory').toBe('docs/a.md');
    expect(joinMountPath('docs/', 'a.md'), 'a directory with a trailing slash').toBe('docs/a.md');
  });
});
