// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { HookApprovalActions } from './HookApprovalActions';

const NOW = Date.parse('2026-12-04T10:00:00Z');
let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const item = (overrides: Partial<ItemRow> = {}): ItemRow =>
  ({
    id: 'i1',
    folderId: 'f1',
    kind: 'approval',
    urgency: 'normal',
    source: 'hook',
    origin: 'hook:PermissionRequest',
    sessionId: 's1',
    message: 'Wants to run Bash: make',
    textAuthor: 'agent',
    state: 'new',
    occurrences: 1,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    payload: { toolName: 'Bash', toolInput: { command: 'make' }, hold: { expiresAt: new Date(NOW + 14 * 60_000 + 30_000).toISOString() }, classId: 'build.run' },
    ...overrides,
  }) as ItemRow;

async function mount(row: ItemRow, answer: unknown = { itemId: 'i1', state: 'answered' }): Promise<void> {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
  fake = installFakeApi({ hook_approval_answer: answer });
  rendered = await render(createElement(HookApprovalActions, { item: row }));
}

describe('HookApprovalActions', () => {
  it('answers a held request with Allow once', async () => {
    await mount(item());
    expect(byId('hook-approval-allow')?.textContent, 'the primary button').toBe('Allow once');
    expect(byId('hook-approval-class')?.textContent, 'the class from the app record').toBe('Class build.run');
    expect(byId('hook-approval-wait')?.textContent, 'the wait left').toBe("Waits 14 more minutes; then the dialog in the session's terminal decides.");
    await click(byId('hook-approval-allow')!);
    expect(fake.invoke.mock.calls.at(-1), 'allow').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'allow' }]);
  });

  it('denies with the message the user typed, and without one when the field is empty', async () => {
    await mount(item());
    await click(byId('hook-approval-deny')!);
    expect(fake.invoke.mock.calls.at(-1), 'a bare deny').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'deny' }]);
    await click(document.querySelector('[data-testid="hook-approval-deny-disclosure"] button')!);
    const field = byId('hook-approval-message') as HTMLTextAreaElement;
    expect(field.maxLength, 'the message limit of the hook').toBe(500);
    await setValue(field, '  Use the build script  ');
    await click(byId('hook-approval-deny')!);
    expect(fake.invoke.mock.calls.at(-1), 'the deny with the trimmed message').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'deny', message: 'Use the build script' }]);
  });

  it('allows without the typed deny message, which the command takes with a denial only', async () => {
    await mount(item());
    await click(document.querySelector('[data-testid="hook-approval-deny-disclosure"] button')!);
    await setValue(byId('hook-approval-message') as HTMLTextAreaElement, 'Use the build script');
    await click(byId('hook-approval-allow')!);
    expect(fake.invoke.mock.calls.at(-1), 'a plain allow').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'allow' }]);
  });

  it('removes the buttons when the request ends in the terminal', async () => {
    await mount(item());
    await act(async () => fake.emit({ type: 'hooks.approval_changed', itemId: 'other', state: 'closed' }));
    expect(byId('hook-approval-allow'), 'another item changes nothing').not.toBeNull();
    await act(async () => fake.emit({ type: 'hooks.approval_changed', itemId: 'i1', state: 'closed' }));
    expect(byId('hook-approval'), 'no buttons for a closed request').toBeNull();
  });

  it('says so when the request no longer waits', async () => {
    await mount(item(), { ok: false, error: { code: 'refused', message: 'the permission request is closed, not waiting' } });
    await click(byId('hook-approval-allow')!);
    await flush();
    expect(byId('hook-approval-failure')?.textContent, 'app text for the refusal').toBe('The request no longer waits; the session went on without this answer.');
  });

  it('removes the buttons when the wait runs out', async () => {
    await mount(item({ payload: { hold: { expiresAt: new Date(NOW + 45_000).toISOString() } } }));
    expect(byId('hook-approval-wait')?.textContent, 'under a minute').toContain('less than a minute more');
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(byId('hook-approval'), 'the dialog decides now').toBeNull();
  });

  it.each([
    ['an approval the broker does not hold', item({ payload: { toolName: 'Bash' } })],
    ['an item of another origin', item({ origin: 'hook:Notification:permission_prompt' })],
    ['a done item', item({ state: 'done' })],
  ])('renders nothing for %s', async (_name, row) => {
    await mount(row);
    expect(byId('hook-approval'), 'no buttons').toBeNull();
  });

  it('shows no class that is not an identifier', async () => {
    await mount(item({ payload: { hold: { expiresAt: new Date(NOW + 600_000).toISOString() }, classId: '<b>x</b>' } }));
    expect(byId('hook-approval-class'), 'no class line').toBeNull();
  });
});

const revised = (revision: string) => item({ textAuthor: 'app', payload: { hold: { expiresAt: new Date(NOW + 14 * 60000 + 30000).toISOString() }, gate: { classId: 'assistant.launch' }, appLine: { revision } } });
it('binds allow to the read revision and asks for another look after a change', async () => {
  const first = 'a'.repeat(64), second = 'b'.repeat(64);
  await mount(revised(first));
  expect(byId('hook-approval-wait')?.textContent, 'launch wait').toBe('Waits 14 more minutes; then ask the assistant again.');
  await click(byId('hook-approval-allow')!);
  expect(fake.invoke.mock.calls.at(-1), 'read revision sent').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'allow', revision: first }]);
  await rendered!.rerender(createElement(HookApprovalActions, { item: { ...revised(first), occurrences: 2 } }));
  expect(byId('hook-approval-changed'), 'same revision needs no reread').toBeNull();
  await rendered!.rerender(createElement(HookApprovalActions, { item: revised(second) }));
  expect(byId('hook-approval-changed'), 'changed notice').not.toBeNull();
  expect((byId('hook-approval-allow') as HTMLButtonElement).disabled, 'unread card cannot be allowed').toBe(true);
  fake.invoke.mockClear();
  await click(byId('hook-approval-allow')!);
  expect(fake.invoke, 'disabled allow sends nothing').not.toHaveBeenCalled();
  await click(byId('hook-approval-deny')!);
  expect(fake.invoke.mock.calls.at(-1), 'denial has no revision').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'deny' }]);
  await click(byId('hook-approval-reread')!);
  expect(byId('hook-approval-changed'), 'reread dismisses notice').toBeNull();
  fake.respond('hook_approval_answer', { ok: false, error: { code: 'invalid_input', message: 'The card changed at the click.' } });
  await click(byId('hook-approval-allow')!);
  expect(fake.invoke.mock.calls.at(-1), 'second revision sent').toEqual(['hook_approval_answer', { itemId: 'i1', behavior: 'allow', revision: second }]);
  expect(byId('hook-approval-failure')?.textContent, 'broker refusal shown').toBe('The card changed at the click.');
  expect(byId('hook-approval-allow'), 'request keeps waiting').not.toBeNull();
});
