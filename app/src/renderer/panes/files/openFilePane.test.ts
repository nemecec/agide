// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { openFilePane, planOpenFilePane } from './openFilePane';
import { readFilePaneConfig } from './fileConfig';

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
const worktree = { kind: 'worktree', swarmId: 'sw-1', agent: 'worker' } as const;

afterEach(() => {
  Object.defineProperty(window, 'api', { value: undefined, configurable: true, writable: true });
});

describe('planOpenFilePane', () => {
  it('adds a file pane with the root and the path next to the main surface, named after the root', () => {
    const patch = planOpenFilePane(layout() as never, worktree, 'src/a.ts')!;
    expect(patch[0], 'a new instance with the root reference and the relative path').toEqual({ op: 'add', path: '/instances/file-sw-1-wor', value: pane('agide/file', { root: worktree, path: 'src/a.ts' }) });
    expect(patch[1], 'its tab is active').toEqual({ op: 'replace', path: '/arrangement/children/1/tabs', value: { panes: ['main', 'inbox', 'file-sw-1-wor'], active: 'file-sw-1-wor' } });
  });

  it('brings an existing pane for the same file to the front and writes the path into a pane for the same root', () => {
    const same = layout({ 'file-a': pane('agide/file', { root: worktree, path: 'src/a.ts' }) }, ['main', 'file-a']);
    expect(planOpenFilePane(same as never, worktree, 'src/a.ts'), 'the same file').toEqual([
      { op: 'replace', path: '/instances/file-a/config', value: { root: worktree, path: 'src/a.ts' } },
      { op: 'replace', path: '/arrangement/children/1/tabs/active', value: 'file-a' },
    ]);
    const other = layout({ 'file-b': pane('agide/file', { root: worktree }) }, ['main', 'file-b']);
    expect(planOpenFilePane(other as never, worktree, 'src/c.ts')?.[0], 'a pane that browses the root shows the file').toEqual({ op: 'replace', path: '/instances/file-b/config', value: { root: worktree, path: 'src/c.ts' } });
  });

  it('leaves the pane of another root alone and names a mount pane after the mount', () => {
    const view = layout({ 'file-x': pane('agide/file', { root: { kind: 'mount', mountId: 'm1' }, path: 'a' }) });
    expect(planOpenFilePane(view as never, worktree, 'a')?.[0], 'a new pane for the worktree').toMatchObject({ op: 'add' });
    expect(planOpenFilePane(layout() as never, { kind: 'mount', mountId: 'mount-9' })?.[0], 'named after the mount, with no path').toEqual({ op: 'add', path: '/instances/file-mount-9', value: pane('agide/file', { root: { kind: 'mount', mountId: 'mount-9' } }) });
  });
});

describe('openFilePane', () => {
  it('applies the plan against the revision it read and returns a failure message', async () => {
    const fake = installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: {} });
    expect(await openFilePane(worktree, 'src/a.ts'), 'success').toBeUndefined();
    expect(fake.invoke, 'patch with the read revision').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ layoutId: 'default', expectedRevision: 3 }));
    installFakeApi({ layout_get: { ok: false, error: { code: 'failed', message: 'no layout' } } });
    expect(await openFilePane(worktree), 'failure').toBe('no layout');
  });
});

describe('readFilePaneConfig', () => {
  it('keeps a valid root and path and leaves out anything else, so a pane never holds an absolute path of its own', () => {
    expect(readFilePaneConfig({ root: worktree, path: 'src/a.ts' }), 'valid').toEqual({ root: worktree, path: 'src/a.ts' });
    expect(readFilePaneConfig({ root: { kind: 'path', path: '/etc' }, path: '' }), 'a root by path and an empty path').toEqual({});
    expect(readFilePaneConfig({ path: 42 }), 'a path that is not text').toEqual({});
  });
});
