// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { useAssistant, refreshAssistant, callAssistant } from './assistantStore';
const view: AssistantStateView = { offered: true, state: { enabled: false, preferencesNoteId: 'prefs', settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'off', unreadable: false, unretired: [] };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function mount() { const hook = await renderHook(useAssistant); cleanups.push(hook.unmount); return hook; }
it('shares a subscription and reads only relevant events, then releases it', async () => {
  const fake = installFakeApi({ assistant_state: view });
  const a = await mount(); await mount();
  expect(fake.subscriberCount(), 'one event subscription').toBe(1);
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_state'), 'one initial read').toHaveLength(1);
  await act(async () => fake.emit({ type: 'assistant.changed', enabled: false, status: 'off' }));
  await act(async () => fake.emit({ type: 'note.changed', noteId: 'prefs', revision: 2, by: 'disk' }));
  await act(async () => fake.emit({ type: 'note.changed', noteId: 'other', revision: 2, by: 'disk' }));
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_state'), 'assistant and preferences events read again').toHaveLength(3);
  expect(a.current().view, 'view retained').toEqual(view);
  for (const cleanup of cleanups.splice(0)) await cleanup();
  expect(fake.subscriberCount(), 'last view ends subscription').toBe(0);
});
it('ignores an older answer, retains state on refusal, and accepts an undefined answer', async () => {
  const fake = installFakeApi({ assistant_state: view }); const hook = await mount();
  let resolve!: (value: AssistantStateView) => void;
  fake.respond('assistant_state', () => new Promise<AssistantStateView>(done => { resolve = done; }));
  let old!: Promise<void>;
  await act(async () => { old = refreshAssistant(); });
  const next = { ...view, status: 'ready' as const };
  fake.respond('assistant_state', next);
  await act(async () => refreshAssistant());
  await act(async () => { resolve(view); await old; });
  expect(hook.current().view, 'late response cannot replace latest').toEqual(next);
  fake.respond('assistant_state', { ok: false, error: { code: 'refused', message: 'Cannot read' } });
  await act(async () => refreshAssistant());
  expect(hook.current(), 'failure keeps last view').toEqual({ view: next, problem: 'Cannot read' });
  fake.respond('assistant_state', undefined);
  await act(async () => callAssistant('assistant_settings_set', {}));
  expect(hook.current(), 'unanswered command is harmless').toEqual({ view: undefined, problem: undefined });
});
it('ignores a response after the last view leaves', async () => {
  let resolve!: (value: AssistantStateView) => void;
  const fake = installFakeApi({ assistant_state: () => new Promise<AssistantStateView>(done => { resolve = done; }) });
  await mount();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await act(async () => resolve(view));
  fake.respond('assistant_state', () => new Promise(() => {}));
  const hook = await mount();
  expect(hook.current().view, 'closed lifetime cannot populate new view').toBeUndefined();
});

it('clears the previous view before a new pending read', async () => {
  const fake = installFakeApi({ assistant_state: view });
  await mount();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  fake.respond('assistant_state', () => new Promise(() => {}));
  const hook = await mount();
  expect(hook.current().view, 'pending mount has no previous state').toBeUndefined();
});
