import { describe, expect, it } from 'vitest';
import { ACCESS_LIST_ITEM_TEXT } from '../access/types';
import { createMountAccessHandlers, requestPath, targetOf, type MountToolDeps } from './mountAccess';
import type { Mount } from './types';

describe('requestPath', () => {
  it('keeps the root, a file of a one-file mount and a plain path as they are', () => {
    expect(requestPath(''), 'the root of a directory mount and the file of a mount of one file').toBe('');
    expect(requestPath('a.md'), 'a file').toBe('a.md');
    expect(requestPath('docs/notes/a.md'), 'a nested file').toBe('docs/notes/a.md');
  });

  it('drops `.` components, doubled and trailing separators, and lets `..` take the component before it', () => {
    expect(requestPath('docs/./a.md'), 'a dot component').toBe('docs/a.md');
    expect(requestPath('docs//a.md'), 'a doubled separator').toBe('docs/a.md');
    expect(requestPath('docs/a/'), 'a trailing separator').toBe('docs/a');
    expect(requestPath('docs/b/../a.md'), 'a component taken back').toBe('docs/a.md');
    expect(requestPath('.'), 'the root written as a dot').toBe('');
    expect(requestPath('./'), 'the root written with a separator').toBe('');
  });

  it('keeps the spelling of a name, so the composed and the decomposed form are two paths', () => {
    const composed = `caf${String.fromCodePoint(0xe9)}/a.md`;
    const decomposed = `cafe${String.fromCodePoint(0x301)}/a.md`;
    expect(requestPath(decomposed), 'the decomposed form stays').toBe(decomposed);
    expect(requestPath(composed), 'the composed form stays').toBe(composed);
    expect(requestPath(composed), 'the two spellings are two keys').not.toBe(requestPath(decomposed));
  });

  it('keeps the form of a path that the lexical rules refuse, since it never reaches a request', () => {
    expect(requestPath('/etc/hosts'), 'absolute').toBe('/etc/hosts');
    expect(requestPath('../x'), 'above the root').toBe('../x');
  });
});

describe('targetOf', () => {
  const mount = { id: 'm1', nodeId: 'leaf-1' } as Mount;

  it('names the mount by its id and the path in its lexical form', () => {
    expect(targetOf(mount, 'docs/./a.md'), 'the id of the mount, its leaf and the path').toEqual({ kind: 'mount', id: 'm1', nodeId: 'leaf-1', path: 'docs/a.md' });
    expect(targetOf(mount, '').path, 'the root').toBe('');
  });
});

describe('the item text of a mount read', () => {
  const handlers = createMountAccessHandlers({} as MountToolDeps);

  it('names a listing in its own sentence and leaves every other input to the sentence of the action', () => {
    expect(handlers.read.itemText?.({ tool: 'mount_list_dir', path: 'docs' }), 'a listing').toBe(ACCESS_LIST_ITEM_TEXT);
    expect(handlers.read.itemText?.({ tool: 'mount_read', path: 'docs/a.md' }), 'a read').toBeUndefined();
    expect(handlers.read.itemText?.({}), 'an input without a tool').toBeUndefined();
    expect(handlers.write.itemText, 'a write has the sentence of its action').toBeUndefined();
  });
});
