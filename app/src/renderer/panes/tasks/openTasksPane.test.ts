// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { openTasksPane, planOpenTasksPane } from './openTasksPane';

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

describe('planOpenTasksPane', () => {
  it('adds a tasks pane with the folder next to the main surface', () => {
    const patch = planOpenTasksPane(layout() as never, 'f1')!;
    expect(patch[0], 'new instance with the folder').toEqual({ op: 'add', path: '/instances/tasks-f1', value: pane('agide/tasks', { folderId: 'f1' }) });
    expect(patch[1], 'its tab is active').toEqual({ op: 'replace', path: '/arrangement/children/1/tabs', value: { panes: ['main', 'inbox', 'tasks-f1'], active: 'tasks-f1' } });
  });

  it('adds a pane for every folder when none is named, and brings an existing pane of that scope to the front', () => {
    const patch = planOpenTasksPane(layout() as never)!;
    expect(patch[0], 'config without a folder').toEqual({ op: 'add', path: '/instances/tasks-all', value: pane('agide/tasks') });
    const existing = layout({ 'tasks-all': pane('agide/tasks') }, ['main', 'tasks-all']);
    expect(planOpenTasksPane(existing as never), 'the existing pane is activated').toEqual([{ op: 'replace', path: '/arrangement/children/1/tabs/active', value: 'tasks-all' }]);
  });

  it('leaves the pane of another folder alone', () => {
    const view = layout({ 'tasks-f2': pane('agide/tasks', { folderId: 'f2' }) });
    expect(planOpenTasksPane(view as never, 'f1')![0], 'a new pane for f1').toMatchObject({ op: 'add', path: '/instances/tasks-f1' });
  });
});

describe('openTasksPane', () => {
  it('applies the plan against the revision it read and returns a failure message', async () => {
    const fake = installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: {} });
    expect(await openTasksPane('f1'), 'success').toBeUndefined();
    expect(fake.invoke, 'patch with the read revision').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ layoutId: 'default', expectedRevision: 3 }));
    installFakeApi({ layout_get: { ok: false, error: { code: 'failed', message: 'no layout' } } });
    expect(await openTasksPane(), 'read failure').toBe('no layout');
    installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: { ok: false, error: { code: 'failed', message: 'revision moved' } } });
    expect(await openTasksPane(), 'apply failure').toBe('revision moved');
  });
});
