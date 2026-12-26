import { describe, expect, it } from 'vitest';
import { createAppEventBus, type AppEventBus } from '../core/events/index';
import { InMemoryTreeService } from '../core/tree/index';
import { wireWindowTitle } from './windowTitle';

const BASE = 'Work · Agide';

interface Rig {
  readonly tree: InMemoryTreeService;
  readonly events: AppEventBus;
  readonly titles: string[];
  readonly unsubscribe: () => void;
  readonly focus: (nodeId: string) => void;
  readonly latest: () => string | undefined;
}

/** The tree publishes its events on the bus the way the tree module does. */
function rig(options: { base?: string; newId?: () => string } = {}): Rig {
  const tree = new InMemoryTreeService(options.newId);
  const events = createAppEventBus();
  tree.subscribe((event) => events.emit(event));
  const titles: string[] = [];
  const unsubscribe = wireWindowTitle({ events, tree, base: options.base ?? BASE, setTitle: (title) => titles.push(title) });
  return {
    tree,
    events,
    titles,
    unsubscribe,
    focus: (nodeId) => events.emit({ type: 'ui.focus_node', nodeId }),
    latest: () => titles.at(-1),
  };
}

const leaf = (tree: InMemoryTreeService, title: string, parentId: string | null) =>
  tree.createLeaf({ titleSource: 'user', title, parentId, surfaceType: 'browser-tab', surfaceId: `surface-${title}` });

describe('wireWindowTitle: what the title shows', () => {
  it('sets the base when it is wired, before any node is focused', () => {
    const { titles } = rig();
    expect(titles, 'the first and only call').toEqual(['Work · Agide']);
  });

  it('shows the focused leaf, its parent folder and the base', () => {
    const { tree, focus, latest } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    focus(leaf(tree, 'Fix login', folder.id).id);
    expect(latest(), 'leaf, parent and base').toBe('Fix login · Billing · Work · Agide');
  });

  it('leaves out the parent part for a leaf at the top level', () => {
    const { tree, focus, latest } = rig();
    focus(leaf(tree, 'Scratch', null).id);
    expect(latest(), 'leaf and base').toBe('Scratch · Work · Agide');
  });

  it('shows a focused folder with its own parent', () => {
    const { tree, focus, latest } = rig();
    const outer = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const inner = tree.createFolder({ titleSource: 'user', title: 'Invoices', parentId: outer.id });
    focus(inner.id);
    expect(latest(), 'folder, its parent and base').toBe('Invoices · Billing · Work · Agide');
    focus(outer.id);
    expect(latest(), 'a top-level folder has no parent part').toBe('Billing · Work · Agide');
  });

  it('follows the focus from one node to the next', () => {
    const { tree, focus, titles } = rig();
    const first = leaf(tree, 'One', null);
    const second = leaf(tree, 'Two', null);
    focus(first.id);
    focus(second.id);
    expect(titles, 'base, then each focused leaf').toEqual(['Work · Agide', 'One · Work · Agide', 'Two · Work · Agide']);
  });

  it('uses the plain app name as the base when there is no profile', () => {
    const { tree, focus, latest } = rig({ base: 'Agide' });
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    focus(leaf(tree, 'Fix login', folder.id).id);
    expect(latest(), 'leaf, parent and the app name').toBe('Fix login · Billing · Agide');
  });

  it('cleans the titles it reads from the tree', () => {
    const { tree, focus, latest } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Bill\u202Eing' });
    focus(leaf(tree, '  Fix\u200B\u0007 login\n  today ', folder.id).id);
    expect(latest(), 'bidi, zero-width and control characters and line breaks are gone').toBe('Fix login today · Billing · Work · Agide');
  });

  it('shows the base for a node that cannot be read', () => {
    const { focus, titles } = rig();
    expect(() => focus('no-such-node'), 'focusing an unknown node does not throw').not.toThrow();
    expect(titles, 'the title stays the base and is not set again').toEqual(['Work · Agide']);
  });
});

describe('wireWindowTitle: changes while a node is focused', () => {
  it('follows a rename of the focused leaf', () => {
    const { tree, focus, latest } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const node = leaf(tree, 'Fix login', folder.id);
    focus(node.id);
    tree.rename(node.id, 'Fix logout', 'user');
    expect(latest(), 'the new leaf title').toBe('Fix logout · Billing · Work · Agide');
  });

  it('follows a rename of the parent folder', () => {
    const { tree, focus, latest } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    focus(leaf(tree, 'Fix login', folder.id).id);
    tree.rename(folder.id, 'Payments', 'user');
    expect(latest(), 'the new parent title').toBe('Fix login · Payments · Work · Agide');
  });

  it('follows a rename of a focused folder and of its parent', () => {
    const { tree, focus, latest } = rig();
    const outer = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const inner = tree.createFolder({ titleSource: 'user', title: 'Invoices', parentId: outer.id });
    focus(inner.id);
    tree.rename(inner.id, 'Receipts', 'user');
    expect(latest(), 'the focused folder renamed').toBe('Receipts · Billing · Work · Agide');
    tree.rename(outer.id, 'Payments', 'user');
    expect(latest(), 'its parent renamed').toBe('Receipts · Payments · Work · Agide');
  });

  it('does not set the title again for a rename of a node it does not show', () => {
    const { tree, focus, titles } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
    const grandparent = tree.createFolder({ titleSource: 'user', title: 'Everything' });
    const nested = tree.createFolder({ titleSource: 'user', title: 'Nested', parentId: grandparent.id });
    focus(leaf(tree, 'Fix login', nested.id).id);
    const before = titles.length;
    tree.rename(folder.id, 'Elsewhere', 'user');
    tree.rename(other.id, 'Else', 'user');
    tree.rename(grandparent.id, 'Everything else', 'user');
    expect(titles.length, 'no rename of an unrelated node or of the grandparent set a title').toBe(before);
  });

  it('follows a move of the focused leaf into another folder and to the top level', () => {
    const { tree, focus, latest } = rig();
    const billing = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const support = tree.createFolder({ titleSource: 'user', title: 'Support' });
    const node = leaf(tree, 'Fix login', billing.id);
    focus(node.id);
    tree.move(node.id, { parentId: support.id });
    expect(latest(), 'the new parent').toBe('Fix login · Support · Work · Agide');
    tree.move(node.id, { parentId: null });
    expect(latest(), 'no parent at the top level').toBe('Fix login · Work · Agide');
  });

  it('does not set the title again for a move of another node', () => {
    const { tree, focus, titles } = rig();
    const billing = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const support = tree.createFolder({ titleSource: 'user', title: 'Support' });
    focus(leaf(tree, 'Fix login', billing.id).id);
    const other = leaf(tree, 'Other', billing.id);
    const before = titles.length;
    tree.move(other.id, { parentId: support.id });
    expect(titles.length, 'a move of a sibling sets no title').toBe(before);
  });

  it('shows the base again when the focused leaf is removed', () => {
    const { tree, focus, latest } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const node = leaf(tree, 'Fix login', folder.id);
    focus(node.id);
    tree.remove(node.id);
    expect(latest(), 'the base alone').toBe('Work · Agide');
  });

  it('shows the base again when the parent of the focused leaf is removed', () => {
    const { tree, focus, latest } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    focus(leaf(tree, 'Fix login', folder.id).id);
    tree.remove(folder.id);
    expect(latest(), 'the base alone').toBe('Work · Agide');
  });

  it('shows the base again when a folder further up is removed', () => {
    const { tree, focus, latest } = rig();
    const outer = tree.createFolder({ titleSource: 'user', title: 'Everything' });
    const inner = tree.createFolder({ titleSource: 'user', title: 'Billing', parentId: outer.id });
    focus(leaf(tree, 'Fix login', inner.id).id);
    tree.remove(outer.id);
    expect(latest(), 'the base alone').toBe('Work · Agide');
  });

  it('keeps the title when a node that is not shown is removed', () => {
    const { tree, focus, titles } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
    focus(leaf(tree, 'Fix login', folder.id).id);
    const before = titles.length;
    tree.remove(other.id);
    expect(titles.length, 'no title is set').toBe(before);
    expect(titles.at(-1), 'the focused leaf stays shown').toBe('Fix login · Billing · Work · Agide');
  });

  it('forgets a removed focus, so a new node with the same id is not shown by itself', () => {
    const ids = ['reused', 'reused'];
    const { tree, focus, latest } = rig({ newId: () => ids.shift() ?? 'unused' });
    const first = leaf(tree, 'First', null);
    focus(first.id);
    tree.remove(first.id);
    const second = leaf(tree, 'Second', null);
    tree.rename(second.id, 'Second renamed', 'user');
    expect(latest(), 'the base: nothing is focused after the removal').toBe('Work · Agide');
  });

  it('shows the next focused node after a removal', () => {
    const { tree, focus, latest } = rig();
    const first = leaf(tree, 'First', null);
    const second = leaf(tree, 'Second', null);
    focus(first.id);
    tree.remove(first.id);
    focus(second.id);
    expect(latest(), 'the second leaf').toBe('Second · Work · Agide');
  });
});

describe('wireWindowTitle: repeated titles and unsubscribing', () => {
  it('sets a title once when the focus event repeats', () => {
    const { tree, focus, titles } = rig();
    const node = leaf(tree, 'Fix login', null);
    focus(node.id);
    focus(node.id);
    focus(node.id);
    expect(titles, 'base once and the leaf once').toEqual(['Work · Agide', 'Fix login · Work · Agide']);
  });

  it('sets no title for a rename that gives the same text after cleaning', () => {
    const { tree, focus, titles } = rig();
    const node = leaf(tree, 'Fix login', null);
    focus(node.id);
    const before = titles.length;
    tree.rename(node.id, 'Fix\u200B  login', 'user');
    expect(titles.length, 'the cleaned text is the same').toBe(before);
  });

  it('sets no title for a removal that leaves the base unchanged', () => {
    const { tree, titles } = rig();
    const node = leaf(tree, 'Fix login', null);
    tree.remove(node.id);
    expect(titles, 'only the base from the wiring').toEqual(['Work · Agide']);
  });

  it('stops following the bus after the unsubscribe function ran', () => {
    const { tree, focus, unsubscribe, titles } = rig();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const node = leaf(tree, 'Fix login', folder.id);
    focus(node.id);
    unsubscribe();
    const before = titles.length;
    focus(leaf(tree, 'Other', null).id);
    tree.rename(node.id, 'Renamed', 'user');
    tree.rename(folder.id, 'Renamed folder', 'user');
    tree.move(node.id, { parentId: null });
    tree.remove(node.id);
    expect(titles.length, 'no event after the unsubscribe set a title').toBe(before);
  });
});
