import { describe, expect, it } from 'vitest';
import { MODEL_URI_SCHEMES, fileModelUri, noteModelUri, proposalModelUri, reviewModelUri } from './modelUris';

describe('model URIs', () => {
  it('name a review side by changeset, side and file index', () => {
    expect(reviewModelUri('cs_0123', 'old', 3), 'the old side of file 3').toBe('agide-review:/cs_0123/old/3');
    expect(reviewModelUri('cs_0123', 'new', 3), 'the new side differs').not.toBe(reviewModelUri('cs_0123', 'old', 3));
  });

  it('name a file by its root reference and its relative path, each part encoded, and carry no absolute path', () => {
    expect(fileModelUri({ kind: 'mount', mountId: 'm 1' }, 'dir/a b#.ts'), 'a mount file').toBe('agide-file:/mount/m%201/dir/a%20b%23.ts');
    expect(fileModelUri({ kind: 'worktree', swarmId: 'sw1', agent: 'worker' }, 'src/a.ts'), 'a worktree file').toBe('agide-file:/worktree/sw1/worker/src/a.ts');
    expect(fileModelUri({ kind: 'mount', mountId: 'm' }, '../x'), 'a dot-dot part is encoded').toBe('agide-file:/mount/m/%2E%2E/x');
    expect(fileModelUri({ kind: 'worktree', swarmId: 's', agent: 'a/b' }, 'x'), 'a slash in an agent name cannot add a path part').toBe('agide-file:/worktree/s/a%2Fb/x');
  });

  it('name a note and a proposal by id, and use only the schemes of the list', () => {
    expect(noteModelUri('n1'), 'a note').toBe('agide-note:/n1');
    expect(proposalModelUri('p/1'), 'a proposal').toBe('agide-proposal:/p%2F1');
    for (const uri of [reviewModelUri('c', 'new', 0), fileModelUri({ kind: 'mount', mountId: 'm' }, 'a'), noteModelUri('n'), proposalModelUri('p')])
      expect(MODEL_URI_SCHEMES, `the scheme of ${uri}`).toContain(uri.slice(0, uri.indexOf(':')));
  });
});
