// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, renderHook } from '../../testing/render';
import { useHistory } from './useHistory';

it('restores active jobs on open, follows them to completion, and drops forgotten rows', async () => {
  const row = { importId: 'old', state: 'pending', sourceTitle: 'Plan' };
  const fake = installFakeApi({ import_log: { rows: [row] } });
  const tracked = new Set<string>();
  const fail = vi.fn();
  const stripChanged = vi.fn();
  const hook = await renderHook((revision: number) => useHistory(tracked, revision, fail, stripChanged), 0);
  try {
    expect(hook.current().jobs).toEqual([row]);
    fake.respond('import_log', { rows: [{ ...row, state: 'imported' }] });
    await hook.rerender(1);
    expect(hook.current().jobs[0]?.state).toBe('imported');
    fake.respond('import_log', { rows: [] });
    await hook.rerender(2);
    expect(hook.current().jobs).toEqual([]);
  } finally { await act(async () => { await hook.unmount(); }); }
});

it('looks up queued jobs by id and keeps history on its own cursor', async () => {
  const job = { importId: 'own', state: 'failed', error: 'copy_failed', newSessionId: 'new', targetProfile: 'other', requestedAt: 'today' };
  const page = { importId: 'past', state: 'imported' };
  const fake = installFakeApi({ import_log: (input: { importIds?: string[]; cursor?: string }) => {
    if (input.importIds) return { rows: [job] };
    return input.cursor ? { rows: [page] } : { rows: [], next: 'older' };
  } });
  const tracked = new Set(['own']);
  const fail = vi.fn();
  const stripChanged = vi.fn();
  const hook = await renderHook(() => useHistory(tracked, 0, fail, stripChanged));
  try {
    expect(hook.current().jobs).toEqual([job]);
    expect(fake.invoke).toHaveBeenCalledWith('import_log', { importIds: ['own'] });
    expect(hook.current().rows).toEqual([]);
    await act(async () => hook.current().setCursor('older'));
    expect(hook.current().rows).toEqual([page]);
    expect(hook.current().jobs).toEqual([job]);
  } finally { await hook.unmount(); }
});

it('remembers only job ids across dialog mounts and renderer reloads', async () => {
  const store = await import('./trackedJobs');
  store.trackJobs(['one', 'two'], [{ title: 'Private draft' }, { title: 'Proposal' }]);
  expect(store.trackedTitle('one')).toBe('Private draft');
  expect(JSON.parse(sessionStorage.getItem('import.jobIds')!)).toEqual(['one', 'two']);
  vi.resetModules();
  try {
    const reloaded = await import('./trackedJobs');
    expect(reloaded.trackedTitle('one')).toBeUndefined();
    const hook = await renderHook(() => reloaded.useTrackedJobs());
    try {
      expect([...hook.current()]).toEqual(['one', 'two']);
      await act(async () => reloaded.forgetJob('one'));
      expect([...hook.current()]).toEqual(['two']);
    } finally { await hook.unmount(); }
  } finally { sessionStorage.clear(); }
});

it('distinguishes pending jobs from the same batch before and after reload', async () => {
  const batch = '01020304-0000-4000-8000-000000000001';
  const tags = ['01020304-11111111', '01020304-22222222'];
  const ids = ['11111111', '22222222'].map(prefix => batch + ':' + prefix + '-0000-4000-8000-000000000002');
  const titles = ['Atlas design', 'Budget notes'];
  const jobs = ids.map(importId => ({ importId, state: 'pending', targetProfile: 'away', requestedAt: 'today' }));
  const fake = installFakeApi({
    import_log: ({ importIds }: { importIds?: string[] }) => ({ rows: importIds ? jobs : [] }),
    import_stop: ({ importId }: { importId: string }) => {
      jobs.find(job => job.importId === importId)!.state = 'cancelled';
      return { stopped: true };
    },
  });
  const mount = async () => {
    const { History } = await import('./History');
    const { useTrackedJobs } = await import('./trackedJobs');
    const noop = () => {};
    function Jobs() {
      return createElement(History, { tracked: useTrackedJobs(), revision: 0, list: undefined,
        changed: noop, stripChanged: noop, historyRead: noop, forgotten: noop, fail: noop });
    }
    return render(createElement(Jobs));
  };
  const stops = () => [...document.querySelectorAll('button')].filter(el => el.textContent === 'Stop');
  const store = await import('./trackedJobs');
  store.trackJobs(ids, titles.map(title => ({ title })));
  let view = await mount();
  try {
    expect(stops().map(el => el.getAttribute('aria-label'))).toEqual(tags.map((tag, i) => 'Stop job ' + tag + ', ' + titles[i]));
    await view.unmount();
    vi.resetModules();
    view = await mount();
    const controls = stops();
    expect(controls.map(el => el.getAttribute('aria-label'))).toEqual(tags.map(tag => 'Stop job ' + tag));
    controls.forEach((el, i) => expect(el.parentElement?.textContent).toContain('Job ' + tags[i]));
    await act(async () => controls[1]!.click());
    expect(fake.invoke).toHaveBeenCalledWith('import_stop', { importId: ids[1] });
    expect(jobs.map(job => job.state)).toEqual(['pending', 'cancelled']);
  } finally {
    await view.unmount();
    ids.forEach(store.forgetJob);
    sessionStorage.clear();
  }
});

it('names Forget with the short job id and the history title', async () => {
  const { History } = await import('./History');
  const row = { importId: 'legacy-id-321', state: 'failed', sourceTitle: 'Atlas design', sourceFolder: '/work',
    sourceEmail: 'fixture-account', targetProfile: 'own', requestedAt: 'today', mode: 'fork' };
  installFakeApi({ import_log: { rows: [row] } });
  const noop = () => {};
  const view = await render(createElement(History, { tracked: new Set<string>(), revision: 0, list: undefined,
    changed: noop, stripChanged: noop, historyRead: noop, forgotten: noop, fail: noop }));
  try {
    expect(view.container.querySelector('[aria-label="Forget job legacy-i, Atlas design"]')).toBeTruthy();
    expect([...view.container.querySelectorAll('span')].map(el => el.textContent)).toContain('Job legacy-i');
  } finally { await view.unmount(); }
});
