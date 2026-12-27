// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import type { LeafNode } from '../../../core/tree/types';
import { proposalModelUri } from '../../editor/modelUris';
import { render, flush, type Rendered } from '../../testing/render';
import { plainText } from '../review/plainText';
import { initialDocument, type DocumentState } from './documentBuffer';
import { installNoteServer, makeNote } from './noteFake.setup';
import { NotePane } from './NotePane';
import { PreferencesBanner } from './PreferencesBanner';
vi.mock('../../editor', async () => (await import('./editorMock.setup')).editorMock());
const view: AssistantStateView = { offered: true, state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS, preferencesNoteId: 'n1' }, status: 'off', unreadable: false, unretired: [], preferences: { revision: 1, text: 'trusted\n\u202e', trustedAt: '2026-12-01T10:00:00Z', changedOutside: true } };
const state: DocumentState = { ...initialDocument, status: 'ready', base: 'stored\n\u001b[31m', buffer: 'stored\n\u001b[31m', version: 2 };
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); rendered = undefined; });
const byId = (id: string) => rendered!.container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const confirm = () => byId('assistant-prefs-confirm') as HTMLButtonElement;
const click = async (label: string) => act(async () => [...rendered!.container.querySelectorAll('button')].find(b => b.textContent === label)!.click());
async function mount(patch: Partial<DocumentState> = {}, assistant: AssistantStateView | undefined = view) {
  const server = installNoteServer({ responders: { assistant_state: assistant } });
  rendered = await render(createElement(PreferencesBanner, { note: makeNote({ revision: 9 }), state: { ...state, ...patch } }));
  return server;
}
it('shows the time and escaped comparison in separate models', async () => {
  await mount();
  expect(byId('assistant-prefs-banner')?.textContent, 'trusted time').toContain(new Date(view.preferences!.trustedAt).toLocaleString());
  const diff = byId('diff-view')!;
  expect(diff.dataset['original'], 'trusted hidden characters escaped').toBe(plainText(view.preferences!.text, { multiline: true }));
  expect(diff.dataset['modified'], 'stored hidden characters escaped').toBe(plainText(state.base, { multiline: true }));
  expect(diff.dataset['originalUri'], 'trusted model separate').toBe(proposalModelUri('assistant-preferences:trusted:n1'));
  expect(diff.dataset['modifiedUri'], 'stored comparison model separate').toBe(proposalModelUri('assistant-preferences:note:n1'));
  expect(diff.dataset['purpose'], 'comparison purpose').toBe('compare');
  expect(diff.dataset['sideBySide'], 'side by side').toBe('true');
  await click('Hide comparison');
  expect(byId('diff-view'), 'comparison hidden').toBeNull();
  await click('Compare');
  expect(byId('diff-view'), 'comparison reopened').not.toBeNull();
});
it('confirms the editor revision and refreshes the state', async () => {
  const server = await mount();
  server.fake.respond('assistant_preferences_confirm', { confirmed: true });
  await click('Confirm');
  expect(server.calls('assistant_preferences_confirm'), 'editor version sent despite a later note revision').toEqual([{ revision: 2 }]);
  expect(server.calls('assistant_state'), 'state read after confirmation').toHaveLength(2);
});
it.each([
  ['unsaved', { buffer: 'edits' }], ['saving', { saving: true }], ['loading', { status: 'loading' }], ['failed', { status: 'failed' }],
  ['conflict', { conflict: { theirs: 'outside', version: 3, by: 'disk' } }],
] as const)('disables confirmation while %s', async (_label, patch) => {
  const server = await mount(patch);
  expect(confirm().disabled, 'confirmation disabled').toBe(true);
  await click('Confirm');
  expect(server.calls('assistant_preferences_confirm'), 'disabled confirmation sends nothing').toEqual([]);
});
it('disables a pending confirmation and shows stale text and refusal answers', async () => {
  const server = await mount();
  let finish!: (value: unknown) => void;
  server.fake.respond('assistant_preferences_confirm', () => new Promise(resolve => { finish = resolve; }));
  await click('Confirm');
  expect(confirm().disabled, 'pending confirmation disabled').toBe(true);
  await act(async () => finish({ confirmed: false }));
  expect(rendered!.container.textContent, 'stale revision explanation').toContain('The note changed since this text was shown. Look at the comparison again.');
  server.fake.respond('assistant_preferences_confirm', { ok: false, error: { code: 'refused', message: 'Cannot confirm' } });
  await click('Confirm');
  expect(rendered!.container.textContent, 'refusal visible').toContain('Cannot confirm');
});
it('explains a missing trusted row', async () => {
  const { preferences: _preferences, ...withoutRow } = view;
  await mount({}, withoutRow);
  expect(rendered!.container.textContent, 'empty trusted row explanation').toContain('The assistant reads no preferences until you confirm this text');
  expect(byId('diff-view')?.dataset['original'], 'empty trusted text').toBe('');
});
it('hides the banner for another note and an unanswered state', async () => {
  const server = await mount({}, { ...view, state: { ...view.state, preferencesNoteId: 'other' } });
  expect(rendered!.container.textContent, 'other note has no banner').toBe('');
  server.fake.respond('assistant_state', undefined);
  await act(async () => server.fake.emit({ type: 'assistant.changed', enabled: false, status: 'off' }));
  expect(rendered!.container.textContent, 'missing view has no banner').toBe('');
});
it.each([true, false])('shows the length hint only above the limit, changed=%s', async changedOutside => {
  await mount({ buffer: 'a'.repeat(16000) }, { ...view, preferences: { ...view.preferences!, changedOutside } });
  expect(byId('assistant-prefs-long'), 'no hint at limit').toBeNull();
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, buffer: 'a'.repeat(16001) } }));
  expect(byId('assistant-prefs-long')?.textContent, 'hint above limit').toContain('first 16,000 characters');
  expect(Boolean(byId('assistant-prefs-banner')), 'banner follows outside change').toBe(changedOutside);
});
it('keeps the editor text intact and follows an outside change before confirming', async () => {
  const server = installNoteServer({ text: state.base, responders: { assistant_state: view, assistant_preferences_confirm: { confirmed: true } } });
  const node: LeafNode = { id: 'leaf', kind: 'leaf', parentId: 'f', order: 0, title: 'Preferences', titleSource: 'app', surfaceType: 'note', surfaceId: 'n1' };
  rendered = await render(createElement(NotePane, { node, mode: 'edit' }));
  await flush();
  expect((byId('code-editor') as HTMLTextAreaElement).value, 'editor retains raw text').toBe(state.base);
  const reads = server.calls('assistant_state').length;
  await act(async () => server.change('outside\n\u202e', 'disk'));
  await flush();
  expect(server.calls('assistant_state').length, 'outside note event refreshes assistant').toBeGreaterThan(reads);
  expect((byId('code-editor') as HTMLTextAreaElement).value, 'outside raw text retained').toBe('outside\n\u202e');
  await click('Confirm');
  expect(server.calls('assistant_preferences_confirm'), 'outside revision in editor confirmed').toEqual([{ revision: 2 }]);
});

it('reopens a hidden comparison for a new stored revision and excludes unsaved edits', async () => {
  await mount({ buffer: 'unsaved text' });
  expect(byId('diff-view')?.dataset['modified'], 'comparison uses stored text').toBe(plainText(state.base, { multiline: true }));
  await click('Hide comparison');
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, version: 3, base: 'new stored text', buffer: 'unsaved text' } }));
  expect(byId('diff-view')?.dataset['modified'], 'new stored revision opens comparison').toBe('new stored text');
});

it('keeps a hidden comparison closed after the user saves', async () => {
  await mount(); await click('Hide comparison');
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: state.buffer, saving: true } }));
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: state.buffer, version: 3, saving: false } }));
  expect(byId('assistant-prefs-compare'), 'own save keeps comparison hidden').toBeNull();
});

it('reopens a hidden comparison for an outside revision that arrives while the user saves', async () => {
  await mount(); await click('Hide comparison');
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: state.buffer, saving: true } }));
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, version: 3, base: 'outside', saving: true } }));
  expect(byId('diff-view')?.dataset['modified'], 'the outside text is compared').toBe('outside');
});

it('reopens a hidden comparison when a save is refused for an outside revision', async () => {
  await mount(); await click('Hide comparison');
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: 'own text', buffer: 'own text', saving: true } }));
  await rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: 'own text', buffer: 'own text', version: 3, base: 'outside', saving: false } }));
  expect(byId('diff-view')?.dataset['modified'], 'the outside text is compared').toBe('outside');
});

it('keeps a hidden comparison closed when the revision of an own save comes before its answer, and reopens it for that text from outside later', async () => {
  await mount(); await click('Hide comparison');
  const show = (patch: Partial<DocumentState>) => rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: 'own text', buffer: 'own text', ...patch } }));
  await show({ saving: true });
  await show({ version: 3, base: 'own text', saving: true });
  expect(byId('assistant-prefs-compare'), 'the own revision keeps the comparison hidden').toBeNull();
  await show({ version: 3, base: 'own text', saving: false });
  expect(byId('assistant-prefs-compare'), 'the end of the save keeps the comparison hidden').toBeNull();
  await show({ version: 4, base: 'own text' });
  expect(byId('assistant-prefs-compare'), 'a revision after the save reopens the comparison').not.toBeNull();
});


it('keeps comparison hidden when a key arrives between saving and rendering', async () => {
  await mount(); await click('Hide comparison');
  const show = (patch: Partial<DocumentState>) => rendered!.rerender(createElement(PreferencesBanner, { note: makeNote(), state: { ...state, sent: 'sent text', buffer: 'sent text plus key', ...patch } }));
  await show({ saving: true });
  await show({ saving: false, base: 'sent text', version: 3 });
  expect(byId('assistant-prefs-compare'), 'the saved text comes from the action, not the later buffer').toBeNull();
});
