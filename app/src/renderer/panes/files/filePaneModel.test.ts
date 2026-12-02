import { describe, expect, it } from 'vitest';
import { baseNameOf, compareModelUri, directoryOf, editorLanguageOf, entryOfPath, refusalView, rootLabel, sizeLabel } from './filePaneModel';
import { fileModelUri } from '../../editor/modelUris';

describe('file pane model', () => {
  it('splits a relative path into its directory and its name', () => {
    expect(directoryOf('src/core/a.ts'), 'nested').toBe('src/core');
    expect(directoryOf('a.ts'), 'at the root').toBe('');
    expect(baseNameOf('src/core/a.ts'), 'the name').toBe('a.ts');
    expect(baseNameOf('a.ts'), 'a bare name').toBe('a.ts');
  });

  it('names a root by its agent and a mount without a path', () => {
    expect(rootLabel({ kind: 'worktree', swarmId: 'sw1', agent: 'worker' }), 'a worktree').toBe('Worktree of worker');
    expect(rootLabel({ kind: 'mount', mountId: 'm1' }), 'a mount').toBe('Mounted folder');
  });

  it('writes sizes in bytes, kilobytes and megabytes', () => {
    expect([sizeLabel(12), sizeLabel(2048), sizeLabel(5 * 1024 * 1024)], 'three magnitudes').toEqual(['12 B', '2.0 KB', '5.0 MB']);
  });

  it('keeps a language the editor knows and falls back to plain text for any other', () => {
    expect(editorLanguageOf('typescript'), 'known').toBe('typescript');
    expect(editorLanguageOf('cobol'), 'unknown').toBe('plaintext');
  });

  it('gives the disk side of Compare a URI that no open file can have', () => {
    const worktree = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' } as const;
    const mount = { kind: 'mount', mountId: 'm1' } as const;
    expect(compareModelUri(worktree, 'src/a.ts'), 'its own namespace').toBe('agide-file:/compare/worktree/sw1/worker/src/a.ts');
    expect(compareModelUri(mount, 'a.ts'), 'a mount file').toBe('agide-file:/compare/mount/m1/a.ts');
    expect(compareModelUri(worktree, 'src/a.ts'), 'not the URI of the open file').not.toBe(fileModelUri(worktree, 'src/a.ts'));
  });

  it('explains each refusal of the guard and says what is known for one it does not know', () => {
    expect(refusalView('binary', undefined).title, 'a binary file').toBe('This file is not text');
    expect(refusalView('git_dir', 'x').title, 'the repository').toBe("The repository's own files are not edited here");
    expect(refusalView('weird', 'a message'), 'an unknown reason shows the message').toEqual({ title: 'This file cannot be opened', help: 'a message' });
    expect(refusalView(undefined, undefined).help, 'no reason and no message').toBe('Nothing more is known.');
  });

  it('finds the listing entry of a path', () => {
    const entries = [{ name: 'a.ts', path: 'src/a.ts', type: 'file', hidden: false, size: 3 }] as const;
    expect(entryOfPath(entries, 'src/a.ts')?.size, 'found').toBe(3);
    expect(entryOfPath(entries, 'src/b.ts'), 'not found').toBeUndefined();
  });
});
