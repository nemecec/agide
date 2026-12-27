import { expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { assistantMenuEntries } from './assistantMenu';

it.each([true, false])('offers the actions with enabled=%s', (enabled) => {
  const actions = { activity: vi.fn(), startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
  const view: AssistantStateView = { offered: true, status: enabled ? 'ready' : 'off', state: { enabled, settings: DEFAULT_ASSISTANT_SETTINGS }, unreadable: false, unretired: [] };
  const entries = assistantMenuEntries(view, actions);
  expect(entries.map(e => e.label), 'menu labels').toEqual(['Activity', 'Start fresh', enabled ? 'Turn off' : 'Turn on', 'Turn off and remove…']);
  expect(entries[0], 'Activity stands apart').toMatchObject({ separated: true });
  expect(entries[1], 'fresh disabled while off').toMatchObject({ disabled: !enabled });
  expect(actions.activity, 'Activity can be opened while off').not.toHaveBeenCalled();
  expect(entries[3], 'removal marked dangerous').toMatchObject({ danger: true });
  entries.forEach(e => e.run());
  expect(actions.startFresh, 'fresh action').toHaveBeenCalledOnce();
  expect(enabled ? actions.turnOff : actions.turnOn, 'toggle action').toHaveBeenCalledOnce();
  expect(actions.remove, 'remove action').toHaveBeenCalledOnce();
});

it('offers every way off and no start while the state of the assistant is not known', () => {
  const actions = { activity: vi.fn(), startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
  const entries = assistantMenuEntries(undefined, actions);
  expect(entries.map(e => e.label), 'menu labels').toEqual(['Activity', 'Turn off', 'Turn off and remove…']);
  entries[1]!.run();
  expect(actions.turnOff, 'the second entry turns off').toHaveBeenCalledOnce();
});

it('offers a stop retry when off and blocked', () => {
  const actions = { activity: vi.fn(), startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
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
  const actions = { activity: vi.fn(), startFresh: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn(), remove: vi.fn() };
  const entries = assistantMenuEntries({ offered: false, state: { enabled, settings: DEFAULT_ASSISTANT_SETTINGS }, status, unreadable: false, unretired: [] }, actions);
  expect(entries.map(e => e.label), 'menu labels').toEqual(['Activity', ...labels]);
  expect(entries[0], 'the first entry stands apart').toMatchObject({ separated: true });
  entries.forEach(e => e.run());
  expect(actions.turnOff, 'turning off keeps the folder').toHaveBeenCalledTimes(labels.length - 1);
  expect([actions.startFresh, actions.turnOn].flatMap(a => a.mock.calls), 'no start').toEqual([]);
});
