// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { LayoutDocument } from '../../../core/blocks/layout';
import { installFakeApi } from '../../testing/fakeApi';
import { inboxTitle, openAllInbox, openFolderInbox, planOpenAllInbox, planOpenFolderInbox, withFolderInboxTitles } from './inboxMenu';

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

describe('planOpenFolderInbox', () => {
  it('adds an inbox pane scoped to the folder beside the main surface and makes it the active tab', () => {
    const patch = planOpenFolderInbox(layout() as never, 'f-1234567890', 'Billing')!;
    expect(patch[0], 'new instance with the folder and a title').toEqual({
      op: 'add',
      path: '/instances/inbox-f-123456',
      value: pane('agide/inbox', { folderId: 'f-1234567890', title: 'Inbox: Billing' }),
    });
    expect(patch[1], 'the group of the main surface').toEqual({ op: 'replace', path: '/arrangement/children/1/tabs', value: { panes: ['main', 'inbox', 'inbox-f-123456'], active: 'inbox-f-123456' } });
  });

  it('brings the pane that is scoped to the folder to the front instead of adding another', () => {
    const view = layout({ 'inbox-f1': pane('agide/inbox', { folderId: 'f1' }) }, ['main', 'inbox', 'inbox-f1']);
    expect(planOpenFolderInbox(view as never, 'f1', 'Billing'), 'activate only').toEqual([{ op: 'replace', path: '/arrangement/children/1/tabs/active', value: 'inbox-f1' }]);
  });

  it('does not take the unscoped inbox pane or a pane of another folder for the folder', () => {
    const view = layout({ 'inbox-f2': pane('agide/inbox', { folderId: 'f2' }) });
    expect(planOpenFolderInbox(view as never, 'f1', 'Billing')?.[0]?.op, 'a new pane is added').toBe('add');
  });

  it('keeps the tab title short for a long folder name', () => {
    const patch = planOpenFolderInbox(layout() as never, 'f1', 'x'.repeat(100))!;
    const config = (patch[0]?.value as { config: { title: string } }).config;
    expect(config.title.length, 'prefix plus a shortened name').toBeLessThanOrEqual('Inbox: '.length + 40);
    expect(config.title.endsWith('…'), 'marked as cut').toBe(true);
  });

  it('gives an instance id that is not taken yet', () => {
    const view = layout({ 'inbox-f1': pane('agide/inbox', { folderId: 'other' }) });
    expect(planOpenFolderInbox(view as never, 'f1', 'A')?.[0]?.path, 'a taken id gets a suffix').toBe('/instances/inbox-f1-x');
  });
});

describe('openFolderInbox', () => {
  it('applies the plan against the revision it read', async () => {
    const fake = installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: {} });
    expect(await openFolderInbox('f1', 'Billing'), 'success').toBeUndefined();
    expect(fake.invoke, 'patch with the read revision').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ layoutId: 'default', expectedRevision: 3 }));
  });

  it('returns the message of a failure', async () => {
    installFakeApi({ layout_get: { ok: false, error: { code: 'failed', message: 'No layout' } } });
    expect(await openFolderInbox('f1', 'Billing'), 'read failure').toBe('No layout');
    installFakeApi({ layout_get: { ...layout(), layoutId: 'default', revision: 3 }, layout_apply: { ok: false, error: { code: 'conflict', message: 'Stale' } } });
    expect(await openFolderInbox('f1', 'Billing'), 'apply failure').toBe('Stale');
  });
});

describe('planOpenAllInbox', () => {
  const bare = (tabs = ['main'], extra: Record<string, unknown> = {}) => {
    const view = layout(extra, tabs);
    delete (view.layout.instances as Record<string, unknown>)['inbox'];
    return view;
  };

  it('adds an inbox pane without a folder scope next to the main surface and names the new instance', () => {
    const plan = planOpenAllInbox(bare() as never)!;
    expect(plan.patch[0], 'the new instance has no scope').toEqual({ op: 'add', path: '/instances/inbox-all', value: pane('agide/inbox', {}) });
    expect(plan.instanceId, 'the instance id of the added pane').toBe('inbox-all');
    expect(plan.patch[1], 'the pane is the active tab').toEqual({ op: 'replace', path: '/arrangement/children/1/tabs', value: { panes: ['main', 'inbox-all'], active: 'inbox-all' } });
  });

  it('uses the pane without a scope that exists already and ignores a scoped pane', () => {
    const view = bare(['main', 'inbox-f1', 'inbox-x'], { 'inbox-f1': pane('agide/inbox', { folderId: 'f1' }), 'inbox-x': pane('agide/inbox', {}) });
    expect(planOpenAllInbox(view as never), 'the unscoped pane comes to the front').toEqual({
      instanceId: 'inbox-x',
      patch: [{ op: 'replace', path: '/arrangement/children/1/tabs/active', value: 'inbox-x' }],
    });
  });
});

describe('openAllInbox', () => {
  const noInbox = () => {
    const view = layout(undefined, ['main']);
    delete (view.layout.instances as Record<string, unknown>)['inbox'];
    return { ...view, layoutId: 'default', revision: 3 };
  };

  it('applies the plan against the revision it read and returns the instance id', async () => {
    const fake = installFakeApi({ layout_get: noInbox(), layout_apply: {} });
    expect(await openAllInbox(), 'the added pane').toEqual({ instanceId: 'inbox-all' });
    expect(fake.invoke, 'patch with the read revision').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ layoutId: 'default', expectedRevision: 3 }));
  });

  it('returns the pane that another change added between the read and the apply', async () => {
    const views = [noInbox(), { ...layout({ 'inbox-x': pane('agide/inbox') }, ['main', 'inbox-x']), layoutId: 'default', revision: 4 }];
    delete (views[1]!.layout.instances as Record<string, unknown>)['inbox'];
    let revision = 3;
    const fake = installFakeApi({
      layout_get: () => views[revision - 3],
      layout_apply: (input: unknown) => {
        if ((input as { expectedRevision: number }).expectedRevision === 4) return {};
        revision = 4;
        return { ok: false, error: { code: 'invalid_input', message: 'the layout is at revision 4', details: { currentRevision: 4 } } };
      },
    });
    expect(await openAllInbox(), 'the instance id of the pane in the layout').toEqual({ instanceId: 'inbox-x' });
    expect(fake.invoke, 'the pane comes to the front and none is added').toHaveBeenLastCalledWith('layout_apply', {
      layoutId: 'default',
      expectedRevision: 4,
      patch: [{ op: 'replace', path: '/arrangement/children/1/tabs/active', value: 'inbox-x' }],
    });
  });

  it('returns the message of a failure', async () => {
    installFakeApi({ layout_get: { ok: false, error: { code: 'failed', message: 'No layout' } } });
    expect(await openAllInbox(), 'read failure').toEqual({ message: 'No layout' });
    installFakeApi({ layout_get: noInbox(), layout_apply: { ok: false, error: { code: 'conflict', message: 'Stale' } } });
    expect(await openAllInbox(), 'apply failure').toEqual({ message: 'Stale' });
  });
});

describe('the tab title of a folder pane', () => {
  const scoped = layout({ 'inbox-f1': pane('agide/inbox', { folderId: 'f1', title: 'Inbox: Billing' }), 'inbox-f2': pane('agide/inbox', { folderId: 'f2', title: 'Inbox: Ops' }), 'inbox-u': pane('agide/inbox', { title: 'Mine' }), 'other-f1': pane('agide/tree', { folderId: 'f1', title: 'Keep' }) });

  it('names the folder and is cut for a long name', () => {
    expect(inboxTitle('Billing'), 'prefix and name').toBe('Inbox: Billing');
    expect(inboxTitle('x'.repeat(100)).endsWith('…'), 'marked as cut').toBe(true);
  });

  const doc = scoped.layout as unknown as LayoutDocument;

  it('is derived for the panes of the named folders only, without a change to the stored layout', () => {
    const shown = withFolderInboxTitles(doc, { f1: 'Invoices' });
    expect(shown.instances['inbox-f1']?.config, 'the pane of the renamed folder shows the new name').toEqual({ folderId: 'f1', title: 'Inbox: Invoices' });
    expect(shown.instances['inbox-f2']?.config, 'a folder without a known name keeps its stored title').toEqual({ folderId: 'f2', title: 'Inbox: Ops' });
    expect(shown.instances['inbox-u']?.config, 'a pane without a folder is left alone').toEqual({ title: 'Mine' });
    expect(shown.instances['other-f1']?.config, 'a pane of another type that names the folder is left alone').toEqual({ folderId: 'f1', title: 'Keep' });
    expect(doc.instances['inbox-f1']?.config, 'the layout that was passed is not modified').toEqual({ folderId: 'f1', title: 'Inbox: Billing' });
  });

  it('returns the same layout object when every title is current', () => {
    expect(withFolderInboxTitles(doc, { f1: 'Billing', other: 'Elsewhere' }), 'nothing to change').toBe(doc);
    expect(withFolderInboxTitles(doc, {}), 'no names').toBe(doc);
  });
});
