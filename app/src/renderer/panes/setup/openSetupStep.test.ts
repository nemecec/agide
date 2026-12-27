// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { onShowSurface } from '../../layout/showSurface';
import { openSetupStep } from './openSetupStep';
import { setupStatus } from './setupFake.setup';
import { resetSetupStore } from './setupStore';

afterEach(() => resetSetupStore());

const callsOf = (fake: ReturnType<typeof installFakeApi>, id: string) => fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input);

describe('showing the leaf of a setup step', () => {
  it('asks setup_open for the step and leaves the focus to its answer', async () => {
    const fake = installFakeApi({ setup_open: { focusedNodeId: 'leaf-github', status: setupStatus() }, ui_focus_node: {} });
    expect(await openSetupStep('github'), 'no problem').toBeUndefined();
    expect(callsOf(fake, 'setup_open'), 'the step is named, so no other reminder is posted again').toEqual([{ step: 'github' }]);
    expect(callsOf(fake, 'ui_focus_node'), 'no second focus call').toEqual([]);
  });

  it('focuses the leaf of the status when the answer names no focused node', async () => {
    const fake = installFakeApi({ setup_open: { status: setupStatus() }, ui_focus_node: {} });
    expect(await openSetupStep('github'), 'no problem').toBeUndefined();
    expect(callsOf(fake, 'ui_focus_node'), 'the github leaf').toEqual([{ nodeId: 'leaf-github' }]);
  });

  it('answers the words of a refusal of either command', async () => {
    installFakeApi({ setup_open: { ok: false, error: { code: 'failed', message: 'no setup' } } });
    expect(await openSetupStep('github'), 'setup_open refused').toBe('no setup');
    installFakeApi({ setup_open: { status: setupStatus() }, ui_focus_node: { ok: false, error: { code: 'not_found', message: 'gone' } } });
    expect(await openSetupStep('github'), 'focus refused').toBe('gone');
  });

  it('says so for a profile without setup and for a step that has no leaf', async () => {
    const fake = installFakeApi({ setup_open: { status: setupStatus({}, { needed: false, steps: [] }) }, ui_focus_node: {} });
    expect(await openSetupStep('github'), 'no setup').toContain('no setup steps');
    installFakeApi({ setup_open: { status: setupStatus({ github: { leafId: undefined } }) }, ui_focus_node: {} });
    expect(await openSetupStep('github'), 'no leaf').toBe('This step is done already.');
    expect(callsOf(fake, 'ui_focus_node'), 'nothing focused').toEqual([]);
  });
});

it('reveals the setup surface after the service focuses its leaf', async () => {
  let shown = false;
  const stop = onShowSurface(() => { shown = true; });
  installFakeApi({ setup_open: { focusedNodeId: 'leaf-github', status: setupStatus() } });
  await openSetupStep('github');
  stop();
  expect(shown, 'the focused setup surface is visible').toBe(true);
});
