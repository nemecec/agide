import { assistantBlockedSchema } from './schemas';
import { describe, expect, it } from 'vitest';
import { assistantSettingsSchema, assistantStateFileSchema, disableInput, preferencesConfirmInput, treeInput } from './schemas';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantSettings, type AssistantState } from './types';

const defaults = DEFAULT_ASSISTANT_SETTINGS;
const accepts = (input: unknown): boolean => assistantSettingsSchema.safeParse(input).success;
const withWake = (wake: Record<string, unknown>): unknown => ({ ...defaults, wake: { ...defaults.wake, ...wake } });

describe('the settings of the assistant', () => {
  it('takes the defaults as they are', () => {
    const settings: AssistantSettings = assistantSettingsSchema.parse(defaults);
    expect(settings, 'the parsed defaults').toEqual(defaults);
    expect(defaults, 'the values of the record').toEqual({
      model: 'sonnet',
      dailyUsd: 3,
      readers: { model: 'haiku', dailyUsd: 1 },
      wake: { facts: [], minutes: 15, perDay: 24 },
    });
  });

  it.each([
    ['the daily estimate', (value: number) => ({ ...defaults, dailyUsd: value }), 0, 1_000, 0.01],
    ['the daily estimate of the readers', (value: number) => ({ ...defaults, readers: { ...defaults.readers, dailyUsd: value } }), 0, 1_000, 0.01],
    ['the minutes between wake lines', (value: number) => withWake({ minutes: value }), 5, 240, 1],
    ['the wake lines of a day', (value: number) => withWake({ perDay: value }), 1, 96, 1],
  ])('bounds %s', (what, settingsWith, min, max, step) => {
    expect(accepts(settingsWith(min)), `${what} at ${min}`).toBe(true);
    expect(accepts(settingsWith(max)), `${what} at ${max}`).toBe(true);
    expect(accepts(settingsWith(min - step)), `${what} below ${min}`).toBe(false);
    expect(accepts(settingsWith(max + step)), `${what} above ${max}`).toBe(false);
    expect(accepts(settingsWith(Number.POSITIVE_INFINITY)), `${what} without an end`).toBe(false);
  });

  it('takes whole numbers for the wake limits', () => {
    expect(accepts(withWake({ minutes: 7.5 })), 'half a minute').toBe(false);
    expect(accepts(withWake({ perDay: 1.5 })), 'half a wake line').toBe(false);
  });

  it('takes the three models and no other', () => {
    for (const model of ['haiku', 'sonnet', 'opus']) expect(accepts({ ...defaults, model }), `the model ${model}`).toBe(true);
    expect(accepts({ ...defaults, model: 'claude-opus-5-6' }), 'a full model id').toBe(false);
    expect(accepts({ ...defaults, readers: { ...defaults.readers, model: 'other' } }), 'an unknown model of the readers').toBe(false);
  });

  it('takes the facts that may wake the assistant, without its own proposals and readers', () => {
    const facts = ['session_ended', 'session_waiting', 'task_started', 'swarm_changed', 'review_ready', 'janitor_card'];
    expect(accepts(withWake({ facts })), 'every wake fact').toBe(true);
    for (const fact of ['proposal_decided', 'reader_done']) expect(accepts(withWake({ facts: [fact] })), `the fact ${fact}`).toBe(false);
  });

  it('takes quiet hours as two times of a day', () => {
    expect(accepts(withWake({ quiet: { from: '22:00', to: '07:30' } })), 'a night').toBe(true);
    expect(accepts(withWake({ quiet: { from: '00:00', to: '23:59' } })), 'the first and the last minute').toBe(true);
    for (const time of ['24:00', '7:30', '12:60', '12:00:00']) expect(accepts(withWake({ quiet: { from: time, to: '07:00' } })), `the time ${time}`).toBe(false);
    expect(accepts(withWake({ quiet: { from: '22:00' } })), 'quiet hours without an end').toBe(false);
  });

  it('refuses an unknown key at every level', () => {
    expect(accepts({ ...defaults, extra: 1 }), 'in the settings').toBe(false);
    expect(accepts({ ...defaults, readers: { ...defaults.readers, extra: 1 } }), 'in the readers').toBe(false);
    expect(accepts(withWake({ extra: 1 })), 'in the wake settings').toBe(false);
  });
});

describe('the state file of the assistant', () => {
  const file = { schema: 1, enabled: true, settings: defaults };

  it('reads as a state with and without the ids', () => {
    const { schema, ...state } = assistantStateFileSchema.parse(file);
    const bare: AssistantState = state;
    expect(schema, 'the version of the file').toBe(1);
    expect(bare, 'a state without ids').toEqual({ enabled: true, settings: defaults });
    const ids = { folderId: 'f1', leafId: 'l1', sessionId: 's1', preferencesNoteId: 'n1' };
    expect(assistantStateFileSchema.parse({ ...file, ...ids }), 'a state with every id').toEqual({ ...file, ...ids });
  });

  it('refuses another version, an empty id, an unknown key and broken settings', () => {
    const reads = (input: unknown): boolean => assistantStateFileSchema.safeParse(input).success;
    expect(reads({ ...file, schema: 2 }), 'version 2').toBe(false);
    expect(reads({ ...file, folderId: '' }), 'an empty folder id').toBe(false);
    expect(reads({ ...file, extra: true }), 'an unknown key').toBe(false);
    expect(reads({ ...file, settings: { ...defaults, model: 'other' } }), 'settings out of the schema').toBe(false);
  });
});

describe('the inputs of the commands', () => {
  it('bounds the depth of the tree and takes null for the whole tree', () => {
    const reads = (input: unknown): boolean => treeInput.safeParse(input).success;
    expect(reads({}), 'no input').toBe(true);
    expect(reads({ folderId: null, depth: 1 }), 'the whole tree, one level').toBe(true);
    expect(reads({ folderId: 'f1', depth: 8 }), 'a folder, eight levels').toBe(true);
    expect(reads({ depth: 0 }), 'the depth 0').toBe(false);
    expect(reads({ depth: 9 }), 'the depth 9').toBe(false);
    expect(reads({ folderId: '' }), 'an empty folder id').toBe(false);
    expect(reads({ node: 'f1' }), 'an unknown key').toBe(false);
  });

  it('takes a revision from 1 and an optional removal', () => {
    expect(preferencesConfirmInput.safeParse({ revision: 1 }).success, 'the first revision').toBe(true);
    expect(preferencesConfirmInput.safeParse({ revision: 0 }).success, 'the revision 0').toBe(false);
    expect(preferencesConfirmInput.safeParse({}).success, 'no revision').toBe(false);
    expect(disableInput.safeParse({}).success, 'a plain turn off').toBe(true);
    expect(disableInput.safeParse({ remove: true }).success, 'a turn off that removes').toBe(true);
    expect(disableInput.safeParse({ remove: 'yes' }).success, 'a removal that is no boolean').toBe(false);
  });
});

it('accepts a failed stop reason in assistant state and events', () => {
  expect(assistantBlockedSchema.parse({ reason: 'stop_failed' }), 'failed stop schema').toEqual({ reason: 'stop_failed' });
});
