// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { openActivityPane, planOpenActivityPane } from './openActivityPane';

const pane = (type: string, config: Record<string, unknown> = {}) => ({ type, version: '^1', configVersion: 1, config });
const layout = (extra: Record<string, unknown> = {}, tabs = ['main', 'inbox'], active = 'main') => ({
  layout: {
    schemaVersion: 1,
    revision: 3,
    id: 'default',
    title: 'default',
    instances: { tree: pane('agide/tree'), main: pane('agide/surface-host'), inbox: pane('agide/inbox'), ...extra },
    arrangement: { split: 'row', children: [{ tabs: { panes: ['tree'] } }, { tabs: { panes: tabs, active } }] },
  },
});

afterEach(() => {
  Object.defineProperty(window, 'api', { value: undefined, configurable: true, writable: true });
});

describe('planOpenActivityPane', () => {
  it('adds Activity next to the main surface', () => {
    const patch = planOpenActivityPane(layout() as never)!;
    expect(patch[0], 'new Activity instance').toEqual({ op: 'add', path: '/instances/assistant-activity', value: pane('agide/assistant') });
    expect(patch[1], 'its tab is active').toEqual({ op: 'replace', path: '/arrangement/children/1/tabs', value: { panes: ['main', 'inbox', 'assistant-activity'], active: 'assistant-activity' } });
  });

  it('brings an existing Activity pane to the front', () => {
    const patch = planOpenActivityPane(layout() as never)!;
    expect(patch[0], 'empty Activity config').toEqual({ op: 'add', path: '/instances/assistant-activity', value: pane('agide/assistant') });
    const existing = layout({ 'assistant-activity': pane('agide/assistant') }, ['main', 'assistant-activity']);
    expect(planOpenActivityPane(existing as never), 'the existing pane is activated').toEqual([{ op: 'replace', path: '/arrangement/children/1/tabs/active', value: 'assistant-activity' }]);
  });


});

describe('openActivityPane', () => {
  it('applies the plan against the revision it read and returns a failure message', async () => {
    const fake = installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: {} });
    expect(await openActivityPane(), 'success').toBeUndefined();
    expect(fake.invoke, 'patch with the read revision').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ layoutId: 'default', expectedRevision: 3 }));
    installFakeApi({ layout_get: { ok: false, error: { code: 'failed', message: 'no layout' } } });
    expect(await openActivityPane(), 'read failure').toBe('no layout');
    installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: { ok: false, error: { code: 'failed', message: 'revision moved' } } });
    expect(await openActivityPane(), 'apply failure').toBe('revision moved');
  });
});

it('explains a layout with no place for Activity', async () => {
  installFakeApi({ layout_get: { layout: { instances: {}, arrangement: { split: 'row', children: [] } }, layoutId: 'default', revision: 1 } });
  expect(await openActivityPane(), 'no layout destination').toBe('The layout has no place for the Activity view.');
});
