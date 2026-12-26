// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { offersUndo, type AuditEntry } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { AssistantActivityPane } from './AssistantActivityPane';
import { formatTime } from '../coord/coordModel';
import { PANE_COMPONENTS } from '../paneComponents';
vi.mock('../../ui/Select', () => ({ Select: ({ value, onValueChange, options, ...props }: { value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[] }) => createElement('select', { ...props, value, onChange: (e: { target: { value: string } }) => onValueChange(e.target.value) }, options.map(option => createElement('option', { key: option.value, value: option.value }, option.label))) }));
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); rendered = undefined; });
const node = { parentId: null, index: 0, title: 'RAW-TITLE-MARKER', titleSource: 'user' as const };
const row = (auditId: string, patch: Partial<AuditEntry> = {}): AuditEntry => ({ auditId, at: '2026-12-01T10:00:00Z', sessionId: 's', command: 'assistant_organise', summary: 'Planning ' + auditId, outcome: 'ok', undo: { op: 'rename', nodeId: 'n', before: node, after: node }, ...patch });
const show = async () => { rendered = await render(createElement(AssistantActivityPane, { instanceId: 'a', config: {}, inputs: {} })); };
const button = (text: string) => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === text)!;
it('shows app summaries and states, with Undo exactly where the core offers it', async () => {
  const rows = [row('ok'), row('pending', { outcome: 'pending' }), row('refused', { outcome: 'refused' }), row('failed', { outcome: 'failed' }), row('interrupted', { outcome: 'failed', code: 'interrupted' }), row('claimed', { undoClaimedAt: 'today' }), row('undone', { undoneAt: 'today' })];
  installFakeApi({ assistant_audit_list: rows }); await show();
  expect(PANE_COMPONENTS['agide/assistant'], 'registered pane').toBe(AssistantActivityPane);
  for (const entry of rows) {
    const tr = rendered!.container.querySelector(`[data-audit="${entry.auditId}"]`)!;
    expect(tr.textContent, 'time visible').toContain(formatTime(entry.at));
    expect(tr.textContent, 'summary visible').toContain(entry.summary);
    expect(tr.querySelector('button') !== null, 'Undo follows shared rule').toBe(offersUndo(entry));
  }
  expect(rendered!.container.textContent, 'unknown undo end explained').toContain('An undo began');
  expect(rendered!.container.textContent, 'raw undo titles never shown').not.toContain('RAW-TITLE-MARKER');
});
it.each([
  [{ status: 'skipped', reason: 'The folder has changed since.' }, 'Not undone: The folder has changed since.'],
  [{ ok: false, error: { code: 'refused', message: 'Cannot undo' } }, 'Cannot undo'],
  [undefined, 'The app did not say whether it was undone. Look at the tree.'],
] as const)('shows the undo answer at its row', async (answer, text) => {
  installFakeApi({ assistant_audit_list: [row('one')], assistant_audit_undo: answer }); await show();
  await act(async () => button('Undo').click());
  expect(rendered!.container.querySelector('[data-audit="one"] [role="status"]')?.textContent, 'row result').toBe(text);
});
it('disables every Undo while it runs and refreshes after a recorded undo', async () => {
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ assistant_audit_list: [row('one'), row('two')], assistant_audit_undo: () => new Promise(done => { resolve = done; }) }); await show();
  await act(async () => button('Undo').click());
  expect([...rendered!.container.querySelectorAll('button')].every(button => button.disabled), 'all undos disabled').toBe(true);
  fake.respond('assistant_audit_list', [row('one', { undoneAt: 'today' }), row('two')]);
  await act(async () => resolve({ status: 'undone' }));
  expect(rendered!.container.querySelector('[data-audit="one"]')?.textContent, 'refreshed undo').toContain('Done, undone');
});
it('filters loaded rows and distinguishes an empty audit from filters with no match', async () => {
  const fake = installFakeApi({ assistant_audit_list: Array.from({ length: 50 }, (_, n) => row(String(n))) }); await show();
  const select = rendered!.container.querySelector('select')!;
  await act(async () => { select.value = 'starts'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(rendered!.container.textContent, 'filtered empty state').toContain('No loaded row fits these filters');
  expect(button('Older'), 'Older survives filters').toBeDefined();
  fake.respond('assistant_audit_list', []);
  await act(async () => button('Older').click());
  expect(button('Older'), 'short page ends older link').toBeUndefined();
  await rendered!.unmount(); rendered = undefined;
  await show();
  expect(rendered!.container.textContent, 'empty audit help').toContain('The assistant has done nothing yet');
});
it('shows a failed list call', async () => {
  installFakeApi({ assistant_audit_list: { ok: false, error: { code: 'failed', message: 'Cannot read audit' } } }); await show();
  expect(rendered!.container.textContent, 'read failure').toContain('Cannot read audit');
});

it('filters by result and shows escaped summaries', async () => {
  installFakeApi({ assistant_audit_list: [row('one', { summary: 'Plan\u202e', outcome: 'refused' }), row('two')] }); await show();
  const select = rendered!.container.querySelectorAll('select')[1]!;
  await act(async () => { select.value = 'refused'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(rendered!.container.querySelectorAll('[data-audit]').length, 'one refused row').toBe(1);
  expect(rendered!.container.textContent, 'summary hidden mark escaped').not.toContain('\u202e');
  expect(rendered!.container.querySelector('[data-audit="one"]'), 'refused row retained').not.toBeNull();
});

it.each([true, false])('describes content only after a successful first read, success=%s', async success => {
  let answer!: (value: unknown) => void;
  installFakeApi({ assistant_audit_list: () => new Promise(resolve => { answer = resolve; }) });
  await show();
  expect(rendered!.container.textContent, 'read is pending').toContain('Loading activity');
  expect(rendered!.container.textContent, 'pending is not empty').not.toContain('has done nothing');
  await act(async () => answer(success ? [] : { ok: false, error: { code: 'failed', message: 'Cannot read audit' } }));
  expect(rendered!.container.textContent, 'read finished').not.toContain('Loading activity');
  expect(rendered!.container.textContent!.includes('has done nothing'), 'only a successful empty read describes empty content').toBe(success);
});
