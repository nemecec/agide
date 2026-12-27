import { describe, expect, it, vi } from 'vitest';
import { TreeSealedError, TreeError, type TreeEvent, type TreeService } from './types';

/** Behaviour every `TreeService` implementation must show. Call it from the implementation's test file. */
export function describeTreeServiceContract(name: string, create: () => TreeService): void {
  describe(`${name} (TreeService contract)`, () => {
    it('publishes a newly created assistant folder with its seal', () => {
      const tree = create(); const events: TreeEvent[] = [];
      tree.subscribe(event => events.push(event));
      const folder = tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
      expect(tree.get(folder.id)?.sealedBy, 'stored folder sealed').toBe('assistant');
      expect(events[0], 'creation event carries seal').toMatchObject({ node: { sealedBy: 'assistant' } });
      expect(() => tree.createLeaf({ parentId: folder.id, title: 'x', titleSource: 'app', surfaceType: 'note', surfaceId: 'x' }), 'plain creation refuses immediately').toThrow(TreeSealedError);
    });
    it('lists parents before children and siblings in order', () => {
      const tree = create();
      const a = tree.createFolder({ titleSource: 'user', title: 'A' });
      const b = tree.createFolder({ titleSource: 'user', title: 'B' });
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'S', parentId: a.id, surfaceType: 'claude-session', surfaceId: 's1' });
      expect(tree.list().map((n) => n.id), 'depth-first order with siblings by order').toEqual([a.id, leaf.id, b.id]);
    });

    it('inserts at the requested index and keeps sibling orders dense', () => {
      const tree = create();
      const first = tree.createFolder({ titleSource: 'user', title: 'first' });
      const second = tree.createFolder({ titleSource: 'user', title: 'second', index: 0 });
      expect(tree.children(null).map((n) => [n.id, n.order]), 'new node at index 0 pushes the other down').toEqual([
        [second.id, 0],
        [first.id, 1],
      ]);
    });

    it('rejects a move of a folder into its own descendant', () => {
      const tree = create();
      const outer = tree.createFolder({ titleSource: 'user', title: 'outer' });
      const inner = tree.createFolder({ titleSource: 'user', title: 'inner', parentId: outer.id });
      const attempt = () => tree.move(outer.id, { parentId: inner.id });
      expect(attempt, 'move into a descendant throws').toThrow(TreeError);
      expect(tree.get(outer.id)?.parentId, 'tree unchanged after the rejected move').toBeNull();
    });

    it('rejects a move of a folder into a grandchild and leaves the tree unchanged', () => {
      const tree = create();
      const outer = tree.createFolder({ titleSource: 'user', title: 'outer' });
      const mid = tree.createFolder({ titleSource: 'user', title: 'mid', parentId: outer.id });
      const inner = tree.createFolder({ titleSource: 'user', title: 'inner', parentId: mid.id });
      const before = tree.list();
      expect(() => tree.move(outer.id, { parentId: inner.id }), 'move into a grandchild throws cycle').toThrow(
        expect.objectContaining({ code: 'cycle' }),
      );
      expect(tree.list(), 'tree after the rejected move').toEqual(before);
    });

    it('rejects a leaf as a parent', () => {
      const tree = create();
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'S', parentId: null, surfaceType: 'browser-tab', surfaceId: 't1' });
      expect(() => tree.createFolder({ titleSource: 'user', title: 'x', parentId: leaf.id }), 'leaf cannot hold children').toThrow(
        expect.objectContaining({ code: 'parent_not_folder' }),
      );
    });

    it('moves a node and renumbers both sibling lists', () => {
      const tree = create();
      const a = tree.createFolder({ titleSource: 'user', title: 'A' });
      const b = tree.createFolder({ titleSource: 'user', title: 'B' });
      const c = tree.createFolder({ titleSource: 'user', title: 'C' });
      tree.move(a.id, { parentId: c.id });
      expect(tree.children(null).map((n) => n.order), 'old siblings closed the gap').toEqual([0, 1]);
      expect(tree.get(a.id), 'moved node sits under its new parent').toMatchObject({ parentId: c.id, order: 0 });
      expect(tree.get(b.id)?.order, 'B moved up to the first position').toBe(0);
    });

    it('removes a whole subtree and reports every removed node', () => {
      const tree = create();
      const outer = tree.createFolder({ titleSource: 'user', title: 'outer' });
      const inner = tree.createFolder({ titleSource: 'user', title: 'inner', parentId: outer.id });
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'S', parentId: inner.id, surfaceType: 'claude-session', surfaceId: 's1' });
      const events: TreeEvent[] = [];
      tree.subscribe((e) => events.push(e));
      const removed = tree.remove(outer.id);
      expect(removed.map((n) => n.id).sort(), 'removed list holds the root and its descendants').toEqual(
        [outer.id, inner.id, leaf.id].sort(),
      );
      expect(tree.list(), 'tree is empty afterwards').toEqual([]);
      expect(events.map((e) => e.type), 'one subtree event').toEqual(['tree.subtree_removed']);
    });

    it('renames with a trimmed title and rejects an empty one', () => {
      const tree = create();
      const folder = tree.createFolder({ titleSource: 'user', title: 'old' });
      expect(tree.rename(folder.id, '  new  ', 'user').title, 'title is trimmed').toBe('new');
      expect(() => tree.rename(folder.id, '   ', 'user'), 'blank title is rejected').toThrow(
        expect.objectContaining({ code: 'invalid_title' }),
      );
    });

    it('reorders a node inside its parent', () => {
      const tree = create();
      const a = tree.createFolder({ titleSource: 'user', title: 'A' });
      const b = tree.createFolder({ titleSource: 'user', title: 'B' });
      const c = tree.createFolder({ titleSource: 'user', title: 'C' });
      tree.move(a.id, { parentId: null, index: 1 });
      expect(tree.children(null).map((n) => [n.id, n.order]), 'A sits between B and C').toEqual([
        [b.id, 0],
        [a.id, 1],
        [c.id, 2],
      ]);
    });

    it('appends a moved node when the index is absent or past the end', () => {
      const tree = create();
      const a = tree.createFolder({ titleSource: 'user', title: 'A' });
      const b = tree.createFolder({ titleSource: 'user', title: 'B' });
      const target = tree.createFolder({ titleSource: 'user', title: 'target' });
      tree.createFolder({ titleSource: 'user', title: 'existing', parentId: target.id });
      tree.move(a.id, { parentId: target.id });
      tree.move(b.id, { parentId: target.id, index: 99 });
      expect(tree.children(target.id).map((n) => n.id).slice(1), 'moved nodes follow the existing child').toEqual([a.id, b.id]);
    });

    it('moves a leaf to the top level and keeps its surface', () => {
      const tree = create();
      const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'S', parentId: folder.id, surfaceType: 'browser-tab', surfaceId: 't1' });
      const moved = tree.move(leaf.id, { parentId: null });
      expect(moved, 'leaf keeps type and surface id').toMatchObject({ parentId: null, surfaceType: 'browser-tab', surfaceId: 't1' });
    });

    it('rejects a move onto itself and a move under a leaf, leaving the tree unchanged', () => {
      const tree = create();
      const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'S', parentId: null, surfaceType: 'browser-tab', surfaceId: 't1' });
      expect(() => tree.move(folder.id, { parentId: folder.id }), 'folder into itself').toThrow(
        expect.objectContaining({ code: 'cycle' }),
      );
      expect(() => tree.move(folder.id, { parentId: leaf.id }), 'folder under a leaf').toThrow(
        expect.objectContaining({ code: 'parent_not_folder' }),
      );
      expect(tree.children(null).map((n) => n.id), 'top level is as before').toEqual([folder.id, leaf.id]);
    });

    it('refuses creation and a move under a removed folder without losing the source leaf', () => {
      const tree = create();
      const gone = tree.createFolder({ title: 'gone', titleSource: 'user' });
      const leaf = tree.createLeaf({ title: 'kept', titleSource: 'user', parentId: null, surfaceType: 'note', surfaceId: 'n' });
      tree.remove(gone.id);
      const before = tree.list();
      const events: TreeEvent[] = [];
      tree.subscribe(event => events.push(event));
      for (const attempt of [
        () => tree.createLeaf({ title: 'new', titleSource: 'user', parentId: gone.id, surfaceType: 'note', surfaceId: 'new' }),
        () => tree.move(leaf.id, { parentId: gone.id }),
      ]) {
        expect(attempt, 'a stale destination is refused').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(tree.list(), 'the existing leaf keeps its position and surface').toEqual(before);
        expect(events, 'no successful change is announced').toEqual([]);
      }
    });

    it('throws not_found for an unknown node', () => {
      const tree = create();
      expect(() => tree.rename('missing', 'x', 'user'), 'rename of an unknown id').toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(() => tree.remove('missing'), 'remove of an unknown id').toThrow(expect.objectContaining({ code: 'not_found' }));
    });

    it('closes the order gap after removing a middle sibling', () => {
      const tree = create();
      tree.createFolder({ titleSource: 'user', title: 'A' });
      const b = tree.createFolder({ titleSource: 'user', title: 'B' });
      const c = tree.createFolder({ titleSource: 'user', title: 'C' });
      tree.remove(b.id);
      expect(tree.get(c.id)?.order, 'C moved up to position 1').toBe(1);
    });

    it('emits created, renamed and moved events with the changed node', () => {
      const tree = create();
      const events: TreeEvent[] = [];
      tree.subscribe((e) => events.push(e));
      const a = tree.createFolder({ titleSource: 'user', title: 'A' });
      const b = tree.createFolder({ titleSource: 'user', title: 'B' });
      tree.rename(a.id, 'A2', 'user');
      tree.move(a.id, { parentId: b.id });
      expect(
        events.map((e) => e.type),
        'one event per operation, in order',
      ).toEqual(['tree.node_created', 'tree.node_created', 'tree.node_renamed', 'tree.node_moved']);
      expect(events[2], 'rename event carries the old title').toMatchObject({ previousTitle: 'A' });
      expect(events[3], 'move event names the old parent').toMatchObject({ fromParentId: null, node: { parentId: b.id } });
    });

    it('emits nothing for a rejected operation and stops after unsubscribe', () => {
      const tree = create();
      const events: TreeEvent[] = [];
      const off = tree.subscribe((e) => events.push(e));
      const a = tree.createFolder({ titleSource: 'user', title: 'A' });
      expect(() => tree.move(a.id, { parentId: a.id }), 'cycle is rejected').toThrow(TreeError);
      off();
      tree.createFolder({ titleSource: 'user', title: 'B' });
      expect(events.map((e) => e.type), 'only the first creation was observed').toEqual(['tree.node_created']);
    });

    it('keeps the change and informs later listeners when a listener throws', () => {
      const tree = create();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const later: string[] = [];
        tree.subscribe(() => {
          throw new Error('listener failed');
        });
        tree.subscribe((e) => later.push(e.type));
        const folder = tree.createFolder({ titleSource: 'user', title: 'A' });
        expect(tree.get(folder.id), 'the folder exists although a listener threw').toBeDefined();
        expect(later, 'a listener after the failing one still ran').toEqual(['tree.node_created']);
        expect(errors, 'the listener error was reported').toHaveBeenCalledOnce();
      } finally {
        errors.mockRestore();
      }
    });

    it('stores the source of a title with a new node', () => {
      const tree = create();
      const folder = tree.createFolder({ title: 'F', titleSource: 'user' });
      const leaf = tree.createLeaf({ title: 'L', titleSource: 'external', parentId: folder.id, surfaceType: 'browser-tab', surfaceId: 't1' });
      expect([folder, leaf].map((node) => node.titleSource), 'the sources of the created nodes').toEqual(['user', 'external']);
      expect(tree.get(leaf.id)?.titleSource, 'the source of a node read again').toBe('external');
      expect(folder.sealedBy, 'a new folder is open').toBeUndefined();
    });

    it('stores the title of an agent on one line, without escape codes and without characters that hide or reorder text', () => {
      const tree = create();
      const marked = ' in\u202Evo\u200Bice\u3164\u001B[31m\n2\uFE0F ';
      for (const titleSource of ['agent', 'assistant'] as const) {
        const folder = tree.createFolder({ title: marked, titleSource });
        const leaf = tree.createLeaf({ title: marked, titleSource, parentId: folder.id, surfaceType: 'note', surfaceId: titleSource });
        const renamed = tree.rename(tree.createFolder({ title: 'F', titleSource: 'user' }).id, marked, titleSource);
        for (const node of [folder, leaf, renamed]) expect(tree.get(node.id)?.title, `${titleSource} ${node.kind}`).toBe('invoice 2');
        for (const blank of ['\u200B\u3164', '\u2800', '\u180B', '\u0301', '\uD800']) {
          expect(() => tree.rename(folder.id, blank, titleSource), `no name in U+${blank.codePointAt(0)!.toString(16)}`).toThrow(expect.objectContaining({ code: 'invalid_title' }));
        }
        const readable = '\u{1F469}\u200D\u{1F4BB} ❤\uFE0F می\u200Cخواهم';
        expect(tree.rename(folder.id, readable, titleSource).title, `${titleSource}, joined emoji and Persian`).toBe(readable);
      }
    });

    it('keeps the title of another source as it came', () => {
      const tree = create();
      const title = 'مي\u200Cخواهم \u{1F469}\u200D\u{1F4BB} ❤\uFE0F in\u200Bvoice';
      for (const titleSource of ['user', 'app', 'external', 'unknown'] as const) {
        const folder = tree.createFolder({ title, titleSource });
        expect([folder.title, tree.rename(folder.id, `${title} 2`, titleSource).title], titleSource).toEqual([title, `${title} 2`]);
      }
    });

    it('gives a renamed node the source of its new title and never keeps the old one', () => {
      const tree = create();
      const folder = tree.createFolder({ title: 'F', titleSource: 'user' });
      const events: TreeEvent[] = [];
      tree.subscribe((e) => events.push(e));
      expect(tree.rename(folder.id, 'by an agent', 'agent').titleSource, 'the given source').toBe('agent');
      expect(tree.rename(folder.id, 'by the user', 'user').titleSource, 'the next given source').toBe('user');
      expect(tree.get(folder.id)?.titleSource, 'the stored source').toBe('user');
      expect(events.map((e) => (e.type === 'tree.node_renamed' ? e.node.titleSource : e.type)), 'the source in the events').toEqual(['agent', 'user']);
    });

    it('keeps the title sources of a moved node and its destination folder', () => {
      const tree = create();
      const target = tree.createFolder({ title: 'target', titleSource: 'app' });
      const folder = tree.createFolder({ title: 'F', titleSource: 'user' });
      expect(tree.move(folder.id, { parentId: target.id }).titleSource, 'the moved node').toBe('user');
      expect(tree.get(target.id)?.titleSource, 'the folder it moved into').toBe('app');
    });

    it('refuses every plain mutation of a sealed subtree without events or changes', () => {
      const tree = create();
      const folder = tree.createFolder({ titleSource: 'user', title: 'Assistant' });
      const nested = tree.createFolder({ titleSource: 'user', title: 'nested', parentId: folder.id });
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'leaf', parentId: nested.id, surfaceType: 'note', surfaceId: 'n' });
      const other = tree.createFolder({ titleSource: 'user', title: 'other' });
      tree.seal(folder.id, 'assistant');
      const events: TreeEvent[] = [];
      tree.subscribe((event) => events.push(event));
      const before = tree.list();
      const operations = [
        ...[folder.id, nested.id].flatMap((parentId) => [
          () => tree.createFolder({ titleSource: 'user', title: 'blocked', parentId }),
          () => tree.createLeaf({ titleSource: 'user', title: 'blocked', parentId, surfaceType: 'note', surfaceId: 'x' }),
        ]),
        () => tree.move(other.id, { parentId: nested.id }),
        () => tree.move(leaf.id, { parentId: null }),
        () => tree.move(leaf.id, { parentId: other.id }),
        () => tree.move(leaf.id, { parentId: folder.id }),
        () => tree.move(leaf.id, { parentId: nested.id, index: 0 }),
        () => tree.move(folder.id, { parentId: other.id }),
        () => tree.move(folder.id, { parentId: nested.id }),
        () => tree.remove(folder.id), () => tree.remove(leaf.id),
      ];
      for (const operation of operations) {
        expect(operation, 'sealed error class').toThrow(TreeSealedError);
        expect(operation, 'sealed error code').toThrow(expect.objectContaining({ code: 'sealed' }));
        expect(tree.list(), 'refusal leaves the tree unchanged').toEqual(before);
        expect(events, 'refusal emits no event').toEqual([]);
      }
      tree.move(folder.id, { parentId: null, index: 1 });
      tree.move(other.id, { parentId: null, index: 1 });
      tree.rename(folder.id, 'Renamed', 'user');
      tree.rename(leaf.id, 'Renamed leaf', 'user');
      expect(tree.get(folder.id)?.sealedBy, 'renaming preserves the seal').toBe('assistant');
      expect(events.map((event) => event.type), 'allowed changes emit their events').toEqual(['tree.node_moved', 'tree.node_moved', 'tree.node_renamed', 'tree.node_renamed']);
    });

    it('limits handles to their folder and opens the plain tree on unseal', () => {
      const tree = create();
      const folder = tree.createFolder({ titleSource: 'user', title: 'Assistant' });
      const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
      const handle = tree.seal(folder.id, 'assistant');
      const second = tree.seal(folder.id, 'assistant');
      const events: TreeEvent[] = [];
      tree.subscribe((event) => events.push(event));
      const nested = handle.createFolder({ titleSource: 'user', title: 'nested', parentId: folder.id });
      const leaf = second.createLeaf({ titleSource: 'user', title: 'leaf', parentId: nested.id, surfaceType: 'note', surfaceId: 'n' });
      handle.move(leaf.id, { parentId: folder.id });
      handle.move(leaf.id, { parentId: folder.id, index: 0 });
      handle.remove(nested.id);
      expect(events.map((event) => event.type), 'handle uses service events').toEqual(['tree.node_created', 'tree.node_created', 'tree.node_moved', 'tree.node_moved', 'tree.subtree_removed']);
      const outside = [
        () => handle.createFolder({ titleSource: 'user', title: 'outside', parentId: other.id }),
        () => handle.createFolder({ titleSource: 'user', title: 'outside' }),
        () => handle.createLeaf({ titleSource: 'user', title: 'outside', parentId: other.id, surfaceType: 'note', surfaceId: 'n' }),
        () => handle.move(other.id, { parentId: folder.id }),
        () => handle.move(leaf.id, { parentId: other.id }),
        () => handle.move(folder.id, { parentId: null }),
        () => handle.remove(other.id),
      ];
      const before = tree.list();
      const beforeEvents = [...events];
      for (const operation of outside) {
        expect(operation, 'handle rejects outside node').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(tree.list(), 'handle refusal leaves tree unchanged').toEqual(before);
        expect(events, 'handle refusal emits nothing').toEqual(beforeEvents);
      }
      events.length = 0;
      handle.unseal();
      expect(events, 'unseal emits nothing').toEqual([]);
      for (const operation of [
        () => handle.createFolder({ titleSource: 'user', title: 'closed', parentId: folder.id }),
        () => handle.createLeaf({ titleSource: 'user', title: 'closed', parentId: folder.id, surfaceType: 'note', surfaceId: 'n' }),
        () => handle.move(leaf.id, { parentId: folder.id }), () => handle.remove(folder.id), () => handle.unseal(),
      ]) expect(operation, 'unsealed handle rejects calls').toThrow(expect.objectContaining({ code: 'not_found' }));
      tree.createFolder({ titleSource: 'user', title: 'open', parentId: folder.id });
      tree.move(leaf.id, { parentId: other.id });
      tree.remove(folder.id);
      const removable = tree.seal(other.id, 'assistant');
      removable.remove(other.id);
      expect(() => removable.unseal(), 'removed handle rejects calls').toThrow(expect.objectContaining({ code: 'not_found' }));
    });

    it('seals only existing top-level folders and retains parent validation', () => {
      const tree = create();
      const folder = tree.createFolder({ titleSource: 'user', title: 'root' });
      const nested = tree.createFolder({ titleSource: 'user', title: 'nested', parentId: folder.id });
      const leaf = tree.createLeaf({ titleSource: 'user', title: 'leaf', parentId: folder.id, surfaceType: 'note', surfaceId: 'n' });
      for (const id of ['absent', nested.id, leaf.id]) expect(() => tree.seal(id, 'assistant'), 'seal requires a root folder').toThrow(expect.objectContaining({ code: 'not_found' }));
      const events: TreeEvent[] = [];
      tree.subscribe((event) => events.push(event));
      tree.seal(folder.id, 'assistant');
      expect(events, 'seal emits nothing').toEqual([]);
      expect(() => tree.createFolder({ titleSource: 'user', title: 'x', parentId: leaf.id }), 'leaf parent validation precedes seal').toThrow(expect.objectContaining({ code: 'parent_not_folder' }));
      expect(() => tree.move('absent', { parentId: folder.id }), 'unknown node validation precedes seal').toThrow(expect.objectContaining({ code: 'not_found' }));
    });

    it('answers isWithin for the node itself, descendants and strangers', () => {
      const tree = create();
      const outer = tree.createFolder({ titleSource: 'user', title: 'outer' });
      const inner = tree.createFolder({ titleSource: 'user', title: 'inner', parentId: outer.id });
      const other = tree.createFolder({ titleSource: 'user', title: 'other' });
      expect(tree.isWithin(outer.id, outer.id), 'a node is within itself').toBe(true);
      expect(tree.isWithin(inner.id, outer.id), 'a child is within its parent').toBe(true);
      expect(tree.isWithin(other.id, outer.id), 'a sibling folder is not within').toBe(false);
      const mid = tree.createFolder({ titleSource: 'user', title: 'mid', parentId: inner.id });
      const deep = tree.createFolder({ titleSource: 'user', title: 'deep', parentId: mid.id });
      expect(tree.isWithin(deep.id, outer.id), 'a node two levels below the ancestor is within').toBe(true);
      expect(tree.isWithin(outer.id, deep.id), 'an ancestor is not within its descendant').toBe(false);
    });
  });
}
