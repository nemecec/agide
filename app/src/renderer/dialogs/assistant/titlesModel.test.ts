import { expect, it } from 'vitest';
import type { TreeNode, TitleSource } from '../../../core/tree/types';
import { titleRows } from './titlesModel';
const folder = (id: string, parentId: string | null = null, titleSource: TitleSource = 'unknown'): TreeNode => ({ id, parentId, title: id, titleSource, kind: 'folder', order: 0 });
const leaf = (id: string, parentId: string, surfaceType: string, titleSource: TitleSource = 'unknown'): TreeNode => ({ id, parentId, title: id, titleSource, kind: 'leaf', surfaceId: id, surfaceType, order: 0 });
it('filters sources and kinds, preserving tree order and reachable descendants', () => {
  const nodes = [folder('Reviews'), folder('task', 'Reviews'), leaf('session', 'task', 'claude-session'), folder('sub', 'task'), leaf('note', 'sub', 'note', 'external'), leaf('mount', 'sub', 'mount'), folder('tabs'), leaf('tab', 'tabs', 'browser-tab'), folder('agent', null, 'agent'), folder('external', null, 'external'), folder('user', null, 'user'), folder('app', null, 'app'), folder('assistant', null, 'assistant'), leaf('setup', 'Reviews', 'profile-setup'), { ...folder('sealed'), sealedBy: 'assistant' as const }, leaf('secret', 'sealed', 'note'), leaf('external-mount', 'Reviews', 'mount', 'external')];
  const rows = titleRows(nodes);
  expect(rows.map(row => row.nodeId), 'only eligible folders, notes and mounts in tree order').toEqual(['Reviews', 'sub', 'note', 'mount']);
  expect(rows.map(row => row.reachable), 'session descendants marked').toEqual([false, true, true, true]);
  expect(rows[2]?.parent, 'parent named').toBe('sub');
});
it('offers a folder after its session leaf is gone and escapes title and parent', () => {
  const rows = titleRows([{ ...folder('ended'), title: 'a\u202eb' }, { ...leaf('note', 'ended', 'note'), title: 'x\u202ey' }]);
  expect(rows.map(row => row.nodeId), 'ended task folder is offered').toEqual(['ended', 'note']);
  expect(rows[0]?.shown, 'hidden title character escaped').not.toContain('\u202e');
  expect(rows[1]?.parent, 'hidden parent character escaped').toBe(rows[0]?.shown);
});
it('escapes the characters that draw nothing or that only the summary names', () => {
  const hidden = [0x115f, 0x206a, 0xfff9, 0x1d173, 0xe0080];
  const raw = `A${String.fromCodePoint(...hidden)}x`;
  const shown = `A${hidden.map(code => `\\u{${code.toString(16).toUpperCase()}}`).join('')}x`;
  const rows = titleRows([{ ...folder('parent'), title: raw }, { ...folder('child', 'parent'), title: raw }]);
  expect(rows.map(row => row.shown), 'every hidden character of the title escaped').toEqual([shown, shown]);
  expect(rows[1]?.parent, 'every hidden character of the parent escaped').toBe(shown);
  expect(rows[0]?.title, 'the stored title goes to the command').toBe(raw);
});
it('keeps a skipped title of every untrusted source with the reason and drops one the assistant reads', () => {
  const nodes = [folder('agent', null, 'agent'), folder('external', null, 'external'), folder('unknown'), folder('user', null, 'user'), folder('app', null, 'app'), folder('assistant', null, 'assistant'), folder('other', null, 'agent')];
  const rows = titleRows(nodes, new Set(['agent', 'external', 'unknown', 'user', 'app', 'assistant', 'gone']));
  expect(rows.map(row => [row.nodeId, row.changed]), 'skipped rows with their reasons').toEqual([
    ['agent', 'an agent changed this title after you opened the list'],
    ['external', 'this title changed after you opened the list'],
    ['unknown', 'this title changed after you opened the list'],
  ]);
  expect(titleRows([folder('plain')], new Set(['another']))[0], 'a title nobody skipped gives no reason').not.toHaveProperty('changed');
});
it('keeps a skipped title in a folder that holds a session, and none in the sealed folder', () => {
  const nodes = [folder('task', null, 'agent'), leaf('session', 'task', 'claude-session', 'agent'), { ...folder('sealed', null, 'agent'), sealedBy: 'assistant' as const }, leaf('note', 'sealed', 'note', 'agent')];
  const rows = titleRows(nodes, new Set(['task', 'session', 'sealed', 'note']));
  expect(rows.map(row => row.nodeId), 'both nodes outside the sealed folder').toEqual(['task', 'session']);
});
