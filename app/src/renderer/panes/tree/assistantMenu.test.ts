import { expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { assistantMenuEntries } from './assistantMenu';

it.each([true, false])('offers the actions with enabled=%s', (enabled) => {
  const actions = { startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
  const view: AssistantStateView | undefined = enabled === undefined ? undefined : { offered: true, status: enabled ? 'ready' : 'off', state: { enabled, settings: DEFAULT_ASSISTANT_SETTINGS }, unreadable: false, unretired: [] };
  const entries = assistantMenuEntries(view, actions);
  expect(entries.map(e => e.label), 'menu labels').toEqual(['Start fresh', enabled === false ? 'Turn on' : 'Turn off', 'Turn off and remove…']);
  expect(entries[0], 'fresh disabled while off').toMatchObject({ separated: true, disabled: enabled === false });
  expect(entries[2], 'removal marked dangerous').toMatchObject({ danger: true });
  entries.forEach(e => e.run());
  expect(actions.startFresh, 'fresh action').toHaveBeenCalledOnce();
  expect(enabled === false ? actions.turnOn : actions.turnOff, 'toggle action').toHaveBeenCalledOnce();
  expect(actions.remove, 'remove action').toHaveBeenCalledOnce();
});

it('offers a stop retry when off and blocked', () => {
  const actions = { startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
  const entries = assistantMenuEntries({ offered: true, status: 'blocked', state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS }, unreadable: false, unretired: [] }, actions);
  expect(entries.map(e => e.label), 'no Turn on during failed stop').not.toContain('Turn on');
  entries.find(e => e.label === 'Try again')!.run();
  expect(actions.turnOff, 'retry stops').toHaveBeenCalledOnce();
});

it.each([
  { enabled: true, status: 'off', labels: ['Turn off', 'Turn off and remove…'] },
  { enabled: false, status: 'off', labels: ['Turn off and remove…'] },
  { enabled: false, status: 'blocked', labels: ['Try again', 'Turn off and remove…'] },
] as const)('offers no start, and every way off, while the assistant is not offered: enabled=$enabled, $status', ({ enabled, status, labels }) => {
  const actions = { startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
  const entries = assistantMenuEntries({ offered: false, state: { enabled, settings: DEFAULT_ASSISTANT_SETTINGS }, status, unreadable: false, unretired: [] }, actions);
  expect(entries.map(e => e.label), 'menu labels').toEqual(labels);
  expect(entries[0], 'the first entry stands apart').toMatchObject({ separated: true });
  entries.forEach(e => e.run());
  expect(actions.turnOff, 'turning off keeps the folder').toHaveBeenCalledTimes(labels.length - 1);
  expect([actions.startFresh, actions.turnOn].flatMap(a => a.mock.calls), 'no start').toEqual([]);
});
