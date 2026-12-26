import { describe, expect, it } from 'vitest';
import { InMemoryTreeService } from '../tree/index';
import { addScopeGuard, requireInScope } from './scope';
import { CommandError, type Caller } from './types';

function setup() {
  const tree = new InMemoryTreeService();
  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: null });
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Theirs', parentId: null });
  const inside = tree.createFolder({ titleSource: 'user', title: 'Inside', parentId: mine.id });
  const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: mine.id };
  return { tree, mine, theirs, inside, agent };
}

const codeOf = (run: () => void): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof CommandError ? error.code : 'other';
  }
};

describe('requireInScope', () => {
  it('lets the UI name any node and the top level', () => {
    const { tree, theirs } = setup();
    expect(codeOf(() => requireInScope(tree, { kind: 'ui' }, theirs.id)), 'node anywhere').toBeUndefined();
    expect(codeOf(() => requireInScope(tree, { kind: 'ui' }, null)), 'top level').toBeUndefined();
  });

  it('lets an agent name its folder and nodes below it', () => {
    const { tree, mine, inside, agent } = setup();
    expect(codeOf(() => requireInScope(tree, agent, mine.id)), 'own folder').toBeUndefined();
    expect(codeOf(() => requireInScope(tree, agent, inside.id)), 'nested folder').toBeUndefined();
  });

  it('refuses a node elsewhere in the tree as out of scope', () => {
    const { tree, theirs, agent } = setup();
    expect(codeOf(() => requireInScope(tree, agent, theirs.id)), 'other folder').toBe('out_of_scope');
  });

  it('refuses the top level as out of scope', () => {
    const { tree, agent } = setup();
    expect(codeOf(() => requireInScope(tree, agent, null)), 'top level').toBe('out_of_scope');
  });

  it('answers an id that does not exist as not found, not as out of scope', () => {
    const { tree, agent } = setup();
    expect(codeOf(() => requireInScope(tree, agent, 'missing')), 'unknown id').toBe('not_found');
  });
});

describe('a scope guard', () => {
  it('is asked after the folder check with the caller and the node, and refuses as out of scope', () => {
    const { tree, mine, theirs, inside, agent } = setup();
    const asked: unknown[] = [];
    const remove = addScopeGuard({
      outOfScope: (askedTree, caller, nodeId) => {
        asked.push([askedTree === tree, caller, nodeId]);
        return nodeId === inside.id;
      },
    });
    try {
      expect(codeOf(() => requireInScope(tree, agent, inside.id)), 'a node the guard refuses').toBe('out_of_scope');
      expect(codeOf(() => requireInScope(tree, agent, mine.id)), 'a node the guard passes').toBeUndefined();
      expect(codeOf(() => requireInScope(tree, agent, theirs.id)), 'a node outside the folder').toBe('out_of_scope');
      expect(asked, 'the guard got the nodes within the folder').toEqual([
        [true, agent, inside.id],
        [true, agent, mine.id],
      ]);
    } finally {
      remove();
    }
  });

  it('gives the text of the folder check, so a refusal does not tell the two apart', () => {
    const { tree, theirs, inside, agent } = setup();
    const textOf = (nodeId: string): string => {
      try {
        requireInScope(tree, agent, nodeId);
        return '';
      } catch (error) {
        return (error as Error).message.replace(nodeId, '<node>');
      }
    };
    const remove = addScopeGuard({ outOfScope: () => true });
    try {
      expect(textOf(inside.id), 'the text of the guard').toBe(textOf(theirs.id));
      expect(textOf(inside.id), 'the text names the node').toContain('node <node> is not in your folder');
    } finally {
      remove();
    }
  });

  it('is not asked for the UI, the top level or an unknown id', () => {
    const { tree, inside, agent } = setup();
    let calls = 0;
    const remove = addScopeGuard({
      outOfScope: () => {
        calls += 1;
        return true;
      },
    });
    try {
      expect(codeOf(() => requireInScope(tree, { kind: 'ui' }, inside.id)), 'the user').toBeUndefined();
      expect(codeOf(() => requireInScope(tree, agent, 'missing')), 'an unknown id').toBe('not_found');
      expect(codeOf(() => requireInScope(tree, agent, null)), 'the top level').toBe('out_of_scope');
      expect(calls, 'the calls of the guard').toBe(0);
    } finally {
      remove();
    }
  });

  it('ends with the function that adding it returned, and leaves the other guards', () => {
    const { tree, mine, inside, agent } = setup();
    const removeFirst = addScopeGuard({ outOfScope: (_tree, _caller, nodeId) => nodeId === inside.id });
    const removeSecond = addScopeGuard({ outOfScope: (_tree, _caller, nodeId) => nodeId === mine.id });
    try {
      removeFirst();
      expect(codeOf(() => requireInScope(tree, agent, inside.id)), 'the node of the removed guard').toBeUndefined();
      expect(codeOf(() => requireInScope(tree, agent, mine.id)), 'the node of the guard that stays').toBe('out_of_scope');
    } finally {
      removeFirst();
      removeSecond();
    }
  });
});
