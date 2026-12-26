import { describe, expect, it } from 'vitest';
import { InMemoryTreeService } from '../tree/index';
import { addScopeGuard, requireInScope } from './scope';
import type { Caller } from './types';

/** What a refusal says of a thing at a node, such as a task: only what the caller named (0004). */
describe('requireInScope for a thing at a node', () => {
  const tree = new InMemoryTreeService();
  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: null });
  const inner = tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: mine.id });
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Theirs', parentId: null });
  const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: mine.id };
  const refusal = (caller: Caller, nodeId: string | null): object | undefined => {
    try {
      requireInScope(tree, caller, nodeId, 'task t1');
      return undefined;
    } catch (error) {
      const { code, message } = error as { code: string; message: string };
      return { code, message };
    }
  };

  it('passes for a node in the folder and for the user', () => {
    expect(refusal(agent, inner.id), 'a node below the folder').toBeUndefined();
    expect(refusal({ kind: 'ui' }, theirs.id), 'the user').toBeUndefined();
  });

  it('names the thing and not the node elsewhere', () => {
    const outside = { code: 'out_of_scope', message: `task t1 is not in your folder ${mine.id}` };
    expect(refusal(agent, theirs.id), 'a node of another folder').toEqual(outside);
    expect(refusal(agent, null), 'the top level, which reads like any other place outside').toEqual(outside);
  });

  it('answers for a removed node as for a thing that does not exist', () => {
    expect(refusal(agent, 'removed'), 'the answer').toEqual({ code: 'not_found', message: 'no task t1' });
  });
});

it('applies registered guards to a labelled object within the folder', () => {
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const caller: Caller = { kind: 'mcp', sessionId: 's', folderId: folder.id };
  const remove = addScopeGuard({ outOfScope: () => true });
  try {
    expect(() => requireInScope(tree, caller, folder.id, 'note n')).toThrow(`note n is not in your folder ${folder.id}`);
  } finally { remove(); }
});
