// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { plainText } from '../review/plainText';
import { ItemCard } from './ItemCard';

/** The parts of the inbox card that `ItemCard` shows around a held permission request and the terminal-dialog reminder. */

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const FAR = new Date(Date.now() + 60 * 60_000).toISOString();

const item = (patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'i1',
  folderId: 'f1',
  folderRemoved: false,
  kind: 'approval',
  state: 'new',
  urgency: 'normal',
  source: 'hook',
  origin: 'hook:PermissionRequest',
  sessionId: 's1',
  linkNodeId: 'leaf1',
  message: 'Wants to run Bash: make',
  textAuthor: 'agent',
  payload: { toolName: 'Bash', toolInput: { command: 'make' }, hold: { expiresAt: FAR } },
  occurrences: 1,
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
  ...patch,
});

async function show(row: ItemRow): Promise<void> {
  installFakeApi({ inbox_context: {} });
  rendered = await render(createElement(ItemCard, { item: row, canPeek: false, peeking: false, onPeek: () => undefined }));
}


const quote = 'a'.repeat(20000) + '\n<b>literal</b>\u202e' + String.fromCodePoint(0xe0041);
const launch = (patch: Partial<ItemRow> = {}) => item({ textAuthor: 'app', payload: {
  classId: 'assistant.launch', hold: { expiresAt: FAR }, toolInput: { prompt: 'raw\u202e' },
  appLine: { revision: 'a'.repeat(64), facts: [{ label: 'Folder', value: 'Plan' }, { label: 'Attention', value: 'Check' }, { label: 'Attention', value: 'Again' }, { label: 'Label\u202e', value: 'Value' + String.fromCodePoint(0xe0041) }], quotes: [{ label: 'Prompt\u202e', text: quote }] },
}, ...patch });
it('shows every app fact and quoted word with hidden characters escaped and raw details closed', async () => {
  await show(launch());
  expect([...document.querySelectorAll('[data-testid="inbox-app-facts"] dt')].map(e => e.textContent), 'fact order and repeated labels').toEqual(['Folder', 'Attention', 'Attention', plainText('Label\u202e')]);
  expect(document.querySelectorAll('dd[data-attention]').length, 'both warnings styled').toBe(2);
  const block = document.querySelector<HTMLElement>('.inbox-quote-text')!;
  expect(block.textContent, 'whole escaped quote').toBe(plainText(quote, { multiline: true }));
  expect(block.tabIndex, 'keyboard scrolls quote').toBe(0);
  expect(block.querySelector('b'), 'markup stays text').toBeNull();
  expect(block.getAttribute('aria-label'), 'escaped label').toBe(plainText('Prompt\u202e'));
  expect(document.querySelector('.inbox-quote')?.textContent, 'long text announced').toContain('Scroll in the block');
  expect(document.querySelector('.inbox-raw-block button')?.getAttribute('aria-expanded'), 'raw details closed').toBe('false');
  for (const id of ['inbox-answer-in-session', 'inbox-answer-note', 'inbox-card-context']) expect(byId(id), id).toBeNull();
  for (const id of ['hook-approval-allow', 'hook-approval-deny']) expect(byId(id), id).not.toBeNull();
  expect(byId('inbox-done')?.title, 'dismiss explains no launch').toContain('The launch does not start');
  const details = [...document.querySelectorAll('button')].find(e => e.textContent === 'Details, text written by the agent')!;
  await act(async () => details.click());
  expect(byId('inbox-raw')?.textContent, 'escaped raw input').toContain('raw');
  expect(byId('inbox-raw')?.textContent, 'no hidden raw mark').not.toContain('\u202e');
});
it('explains an unheld launch without sending the user to answer in its terminal', async () => {
  await show(launch({ payload: { classId: 'assistant.launch', toolInput: { prompt: 'work' } } }));
  expect(byId('inbox-answer-note')?.textContent, 'terminal starts nothing').toContain('an answer in the terminal starts nothing');
  expect(byId('inbox-answer-in-session'), 'no answer button').toBeNull();
});
it('shows rewritten facts and requires another look, including an empty app line', async () => {
  await show(launch());
  const next = launch({ payload: { classId: 'assistant.launch', hold: { expiresAt: FAR }, toolInput: {}, appLine: { revision: 'b'.repeat(64), facts: [{ label: 'Folder', value: 'Other' }], quotes: [] } } });
  await rendered!.rerender(createElement(ItemCard, { item: next, canPeek: false, peeking: false, onPeek: () => {} }));
  expect(byId('inbox-app-facts')?.textContent, 'new facts visible').toContain('Other');
  expect(byId('hook-approval-changed'), 'new revision needs reread').not.toBeNull();
  await rendered!.rerender(createElement(ItemCard, { item: launch({ payload: { appLine: { facts: [], quotes: [] }, toolInput: {} } }), canPeek: false, peeking: false, onPeek: () => {} }));
  expect(byId('inbox-message'), 'unreadable message kept').not.toBeNull();
  expect(document.querySelector('.inbox-raw-block button')?.getAttribute('aria-expanded'), 'empty line details closed').toBe('false');
});
it('does not trust an agent appLine payload', async () => {
  await show(launch({ textAuthor: 'agent', payload: { appLine: { facts: [{ label: 'Forged', value: 'facts' }], quotes: [] }, toolInput: {} } }));
  expect(byId('inbox-app-facts'), 'no forged facts').toBeNull();
  expect(byId('inbox-card-context'), 'ordinary context').not.toBeNull();
  expect(byId('inbox-raw'), 'ordinary details open').not.toBeNull();
});

it('shows a length note for each short quote', async () => {
  await show(launch({ payload: { appLine: { facts: [], quotes: [{ label: 'Goal', text: 'Work' }, { label: 'Prompt', text: 'x' }] } } }));
  const quotes = [...document.querySelectorAll('.inbox-quote')];
  expect(quotes[0]?.textContent, 'short quote length and scroll hint').toContain('This text has 4 characters. Scroll in the block to read all of it.');
  expect(quotes[1]?.textContent, 'one character uses the singular').toContain('This text has 1 character. Scroll in the block to read all of it.');
});
