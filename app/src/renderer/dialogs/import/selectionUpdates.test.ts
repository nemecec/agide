// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { forgetJob } from './trackedJobs';
import { DialogHost } from '../DialogHost';
import { closeDialog, openDialog } from '../dialogStore';
import { DIRECTORY_REFUSALS } from '../../../core/import/types';

const row = (title: string) => ({
  sourceId: 'one', sessionId: title, title, sizeBytes: 1, cwdExists: true, cwd: '/work', imports: [], lastActiveAt: '',
});
const button = (text: string) => [...document.querySelectorAll('button')].find(el => el.textContent === text)!;
const click = (el: HTMLElement) => act(async () => el.click());
const checkbox = (text: string) => [...document.querySelectorAll('label')].find(el => el.textContent?.startsWith(text))!.querySelector('button')!;
const input = (title: string) => document.querySelector<HTMLInputElement>('input[aria-label="' + title + '"]');
const preview = () => act(async () => vi.advanceTimersByTimeAsync(200));
const REFUSED_NOTE = 'Sessions whose working directory the target profile refused were removed from the selection.';
/** What the footer announces. */
const announced = () => [...document.querySelectorAll('.import-footer [role=status]')].map(el => el.textContent);
/** The words below the title of a session in the table. */
const note = (title: string) => input(title)?.closest('td')?.querySelector('small')?.textContent;

async function open(overrides: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  const fake = installFakeApi({
    import_sources: { sources: ['one', 'two'].map(sourceId => ({ sourceId, folderName: sourceId, sessionCount: 1 })) },
    import_candidates: ({ cursor }: { cursor?: string }) => cursor === 'page-two' ? { items: [row('Second')], cursor, firstCursor: 'page-one' } : { items: [row('First')], cursor: 'page-one', firstCursor: 'page-one', next: 'page-two' },
    import_targets: { profiles: [{ id: 'own', name: 'Own', own: true, colour: '' }] }, import_log: { rows: [] },
    import_preview: { warnings: [] }, import_run: { importIds: ['job'] }, import_places_get: { places: [] }, import_place_add: { cancelled: true },
    ui_list_tree: { nodes: [] }, profile_list: { profiles: [] }, browser_views_suspend: { stills: [] }, browser_views_resume: {}, ...overrides,
  });
  const view = await render(createElement(DialogHost));
  await act(async () => openDialog({ kind: 'import-sessions' }));
  return { fake, update: async () => {
    await act(async () => fake.emit({ type: 'import.jobs_changed', importIds: ['job'] }));
    await act(async () => vi.advanceTimersByTimeAsync(0));
  },
    close: async () => { await act(async () => closeDialog()); await view.unmount(); } };
}

afterEach(() => {
  forgetJob('job');
  sessionStorage.clear();
  vi.useRealTimers();
});

it('disables rows with missing folders or transcripts and submits only the eligible rows', async () => {
  const view = await open();
  try {
    view.fake.respond('import_candidates', { items: [row('Ready'), { ...row('Missing'), cwdExists: false }, { ...row('Empty'), sizeBytes: 0 }] });
    await view.update();
    expect(input('Missing')?.disabled).toBe(true);
    expect(input('Empty')?.disabled).toBe(true);
    expect(document.querySelector('tbody')?.textContent).toContain('folder is gone');
    expect(document.querySelector('tbody')?.textContent).toContain('no transcript');
    await click(button('Select shown'));
    await preview();
    await click(button('Import 1 session'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({ items: [{ sourceId: 'one', sessionId: 'Ready' }] }));
  } finally { await view.close(); }
});

it.each([true, false])('refreshes selected history before submission with hide imported %s', async hide => {
  const view = await open();
  try {
    if (!hide) await click(checkbox('Hide sessions already imported'));
    await click(button('Select shown'));
    await preview();
    let finish!: (value: { items: unknown[] }) => void;
    const page = new Promise(resolve => { finish = resolve; });
    view.fake.respond('import_candidates', () => page);
    await view.update();
    expect(button('Import 1 session').disabled, 'waiting for current history').toBe(true);
    await act(async () => finish({ items: hide ? [] : [{ ...row('First'), imports: [{ at: 'today', targetProfileId: 'own', state: 'imported' }] }] }));
    await preview();
    if (hide) {
      expect(button('Import 0 sessions')?.disabled).toBe(true);
      expect(document.querySelector('.import-footer')?.textContent).toMatch(/removed from the selection/i);
    } else {
      await click(button('Import 1 session'));
      expect(document.querySelector('.import-footer')?.textContent).toContain('Import again?');
    }
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toEqual([]);
  } finally { await view.close(); }
});

it('keeps the visible page and selections from both pages after an unrelated job update', async () => {
  const view = await open();
  try {
    await click(input('First')!);
    await click(button('Next sessions'));
    await click(input('Second')!);
    await view.update();
    await preview();
    expect(input('Second')?.checked).toBe(true);
    expect(input('First')).toBeNull();
    expect(button('Import 2 sessions')?.disabled).toBe(false);
  } finally { await view.close(); }
});

it('keeps the page, its selection and excluded sources when the folder picker is cancelled', async () => {
  const view = await open();
  try {
    await click(checkbox('two'));
    await click(button('Next sessions'));
    await click(input('Second')!);
    await click(button('Places…'));
    view.fake.invoke.mockClear();
    await click(button('Add folder…'));
    expect(view.fake.invoke.mock.calls).toEqual([['import_place_add', {}]]);
    expect(checkbox('two').getAttribute('aria-checked')).toBe('false');
    expect(input('Second')?.checked).toBe(true);
  } finally { await view.close(); }
});

it('refreshes again if the strip observes completion after the candidate page was read', async () => {
  const view = await open();
  try {
    const job = { importId: 'watched', state: 'running', targetProfile: 'own', sourceTitle: 'Draft', requestedAt: 'today' };
    view.fake.respond('import_log', { rows: [job] });
    await view.update();
    await click(input('First')!);
    await preview();
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    view.fake.respond('import_log', () => pending);
    await view.update();
    view.fake.respond('import_candidates', { items: [] });
    await act(async () => finish({ rows: [{ ...job, state: 'imported' }] }));
    await preview();
    expect(button('Import 0 sessions')?.disabled).toBe(true);
    expect(document.querySelector('.import-footer')?.textContent).toMatch(/removed from the selection/i);
  } finally { await view.close(); }
});

it('uses the selected title in the jobs strip when the status reply contains only job fields', async () => {
  const view = await open();
  try {
    view.fake.respond('import_log', ({ importIds }: { importIds?: string[] }) => ({
      rows: importIds ? [{ importId: 'job', state: 'running', targetProfile: 'own', requestedAt: 'today', newSessionId: 'new' }] : [],
    }));
    await click(input('First')!);
    await preview();
    await click(button('Import 1 session'));
    expect(document.querySelector('[aria-label="Import jobs"]')?.textContent).toContain('First · running');
    expect(JSON.parse(sessionStorage.getItem('import.jobIds')!)).toEqual(['job']);
  } finally { await view.close(); }
});

it.each(['First sessions', 'Next sessions', 'filter'] as const)('checks fresh history and preview on %s', async path => {
  const view = await open();
  try {
    await click(checkbox('Hide sessions already imported'));
    if (path === 'Next sessions') await click(button('Next sessions'));
    const title = path === 'Next sessions' ? 'Second' : 'First';
    await click(input(title)!);
    await preview();
    if (path === 'First sessions') await click(button('Next sessions'));
    if (path === 'Next sessions') await click(button('First sessions'));
    await preview();
    view.fake.respond('import_candidates', { items: [{ ...row(title), imports: [{ state: 'imported', at: 'today', targetProfileId: 'own' }] }] });
    await click(path === 'filter' ? checkbox('Hide archived desktop sessions') : button(path));
    expect(input(title)?.checked).toBe(true);
    expect(button('Import 1 session').disabled, 'waiting for a fresh preview').toBe(true);
    await preview();
    await click(button('Import 1 session'));
    expect(document.querySelector('.import-footer')?.textContent).toContain('Import again?');
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toEqual([]);
  } finally { await view.close(); }
});

it('removes a selected session whose folder is gone on returning to the first page', async () => {
  const view = await open();
  try {
    await click(input('First')!);
    await click(button('Next sessions'));
    view.fake.respond('import_candidates', { items: [{ ...row('First'), cwdExists: false }] });
    await click(button('First sessions'));
    expect(input('First')?.checked).toBe(false);
    expect(button('Import 0 sessions')?.disabled).toBe(true);
    expect(document.querySelector('.import-footer')?.textContent).toContain('removed from the selection');
  } finally { await view.close(); }
});

it('refreshes five changed jobs together through the visible snapshot cursor', async () => {
  const jobs = Array.from({ length: 5 }, (_, i) => ({ importId: 'job-' + i, state: 'pending', sourceTitle: 'Draft', requestedAt: 'today', targetProfile: 'own' }));
  const view = await open({ import_log: { rows: jobs } });
  try {
    await preview();
    view.fake.invoke.mockClear();
    view.fake.respond('import_log', { rows: jobs.map(job => ({ ...job, state: 'running' })) });
    await view.update();
    await preview();
    const cursors = view.fake.invoke.mock.calls.filter(([id]) => id === 'import_candidates').map(([, args]) => args.cursor);
    expect(cursors).toEqual(['page-one']);
  } finally { await view.close(); }
});

it('finishes the active refresh before one follow-up for later events', async () => {
  const view = await open();
  try {
    let finish!: (value: unknown) => void;
    const held = new Promise(resolve => { finish = resolve; });
    const read = vi.fn().mockReturnValueOnce(held).mockResolvedValue({ items: [row('Latest')] });
    view.fake.respond('import_candidates', read);
    await view.update();
    await view.update();
    await view.update();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => finish({ items: [row('Old')], cursor: 'page-one', firstCursor: 'page-one' }));
    await preview();
    expect(read).toHaveBeenCalledTimes(2);
    expect(input('Latest')).toBeTruthy();
  } finally { await view.close(); }
});

it('shows a folder lookup error beside the folder select and offers only a new folder', async () => {
  const view = await open({ ui_list_tree: { ok: false, error: { code: 'failed', message: 'Folder list unavailable.' } } });
  try {
    const label = [...document.querySelectorAll('label')].find(el => el.textContent === 'Put into folder')!;
    const select = document.getElementById(label.htmlFor)!;
    expect(select.closest('.ui-field')?.textContent).toContain('Folder list unavailable.');
    await act(async () => select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect([...document.querySelectorAll('[role=option]')].map(el => el.textContent)).toEqual(['New folder…']);
  } finally { await view.close(); }
});

const plans = { id: 'existing', kind: 'folder', title: 'Plans' };
function folderSelect() {
  const label = [...document.querySelectorAll('label')].find(el => el.textContent === 'Put into folder')!;
  return document.getElementById(label.htmlFor)!;
}
async function chooseFolder(title: string) {
  await act(async () => folderSelect().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role=option]')].find(el => el.textContent === title)!);
}

it('queues the chosen folder after its tree read recovers', async () => {
  const view = await open({ ui_list_tree: { nodes: [plans] } });
  try {
    await chooseFolder('Plans');
    await click(input('First')!);
    await preview();
    view.fake.respond('ui_list_tree', { ok: false, error: { code: 'failed', message: 'Folder list unavailable.' } });
    await act(async () => view.fake.emit({ type: 'tree.changed' } as never));
    expect(folderSelect().textContent, 'The tree error preserves the chosen folder').toContain('Plans');
    expect(button('Import 1 session').disabled, 'Import waits for the chosen folder to be verified').toBe(true);
    view.fake.respond('ui_list_tree', { nodes: [plans] });
    await act(async () => view.fake.emit({ type: 'tree.changed' } as never));
    await click(button('Import 1 session'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({ folderId: plans.id }));
  } finally { await view.close(); }
});

it.each(['Archive', 'New folder…'])('requires a new destination after removal and accepts %s', async title => {
  const archive = { ...plans, id: 'archive', title: 'Archive' };
  const view = await open({ ui_list_tree: { nodes: [plans, archive] } });
  try {
    await chooseFolder('Plans');
    await click(input('First')!);
    await preview();
    view.fake.respond('ui_list_tree', { nodes: [archive] });
    await act(async () => view.fake.emit({ type: 'tree.changed' } as never));
    const note = 'The chosen folder no longer exists. Choose another destination.';
    expect(folderSelect().closest('.ui-field')?.textContent).toContain(note);
    expect(button('Import 1 session').disabled).toBe(true);
    await click(button('Import 1 session'));
    expect(view.fake.invoke.mock.calls.filter(([name]) => name === 'import_run')).toEqual([]);
    await chooseFolder(title);
    expect(folderSelect().closest('.ui-field')?.textContent).not.toContain(note);
    await click(button('Import 1 session'));
    const destination = title === 'Archive' ? { folderId: archive.id } : { newFolderTitle: 'Imported' };
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining(destination));
  } finally { await view.close(); }
});

it('clears the queue refusal while retrying and displays only the latest refusal', async () => {
  const view = await open();
  const footer = () => document.querySelector('.import-footer')!.textContent;
  const refusal = (message: string) => ({ ok: false, error: { code: 'failed', message } });
  try {
    await click(input('First')!);
    await preview();
    view.fake.respond('import_run', refusal('Queue busy.'));
    await click(button('Import 1 session'));
    expect(footer()).toContain('Queue busy.');
    await preview();
    let finish!: (value: unknown) => void;
    view.fake.respond('import_run', () => new Promise(resolve => { finish = resolve; }));
    await click(button('Import 1 session'));
    expect(footer()).not.toContain('Queue busy.');
    await act(async () => finish(refusal('Queue unavailable.')));
    expect(footer()).toContain('Queue unavailable.');
    expect(footer()).not.toContain('Queue busy.');
    await preview();
    view.fake.respond('import_run', { importIds: ['job'] });
    await click(button('Import 1 session'));
    expect(footer()).not.toContain('Queue unavailable.');
  } finally { await view.close(); }
});

it('drops an unchecked source immediately and waits for a successful replacement scan', async () => {
  const kept = { ...row('Kept'), sourceId: 'two' };
  const view = await open({ import_candidates: { items: [kept, row('Excluded')] } });
  try {
    await click(button('Select shown'));
    await preview();
    let failScan!: (reason: Error) => void;
    view.fake.respond('import_candidates', () => new Promise((_resolve, reject) => { failScan = reject; }));
    await click(checkbox('one'));
    expect(button('Import 1 session')?.disabled).toBe(true);
    await act(async () => failScan(new Error('History unavailable.')));
    await preview();
    expect(document.querySelector('tbody')?.children).toHaveLength(0);
    expect(document.querySelector('.import-footer')?.textContent).toContain('History unavailable.');
    expect(button('Import 1 session').disabled).toBe(true);
    await click(button('Import 1 session'));
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toEqual([]);
    view.fake.respond('import_candidates', { items: [kept] });
    await click(checkbox('Hide archived desktop sessions'));
    await preview();
    await click(button('Import 1 session'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({ items: [{ sourceId: 'two', sessionId: 'Kept' }] }));
  } finally { await view.close(); }
});

it('preserves excluded sources when removing a different place', async () => {
  let ids = ['keep', 'skip', 'remove'];
  const view = await open({
    import_sources: () => ({ sources: ids.map(sourceId => ({ sourceId, folderName: sourceId, sessionCount: 1 })) }),
    import_candidates: ({ sourceIds }: { sourceIds: string[] }) => ({ items: sourceIds.map(id => ({ ...row(id), sourceId: id })) }),
    import_places_get: { places: [{ placeId: 'remove', path: '/remove', enabled: true, origin: 'user', kind: 'folder' }] },
    import_place_remove: () => { ids = ['keep', 'skip', 'new']; return { removed: true }; },
  });
  try {
    await click(checkbox('skip'));
    await click(button('Places…'));
    await click(button('Remove'));
    expect(checkbox('skip').getAttribute('aria-checked')).toBe('false');
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_candidates').at(-1)?.[1].sourceIds).toEqual(['keep', 'new']);
    await click(button('Select shown'));
    await preview();
    await click(button('Import 2 sessions'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({
      items: ['keep', 'new'].map(id => ({ sourceId: id, sessionId: id })),
    }));
  } finally { await view.close(); }
});

async function askAgain() {
  const earlier = { ...row('Earlier'), imports: [{ at: 'today', targetProfileId: 'own', state: 'imported' }] };
  const view = await open({
    import_candidates: { items: [earlier], firstCursor: 'first', cursor: 'first' },
    import_targets: { profiles: [
      { id: 'own', name: 'Own', own: true, colour: '' }, { id: 'other', name: 'Other', own: false, colour: '' },
    ] },
  });
  await click(checkbox('Hide sessions already imported'));
  await click(input('Earlier')!);
  await preview();
  await click(button('Import 1 session'));
  return { ...view, earlier };
}

const confirmClick = (detail: number) => act(async () => {
  button('Confirm import').dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
});

it.each([0, 1])('requires a separate confirmation and accepts activation with click detail %i', async detail => {
  const view = await askAgain();
  try {
    expect(button('Confirm import').disabled).toBe(true);
    await preview();
    expect(button('Confirm import').disabled).toBe(false);
    await confirmClick(2);
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toEqual([]);
    await confirmClick(detail);
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toHaveLength(1);
  } finally { await view.close(); }
});

it('keeps the confirmation through an unrelated refresh and waits for its preview', async () => {
  const view = await askAgain();
  try {
    await preview();
    await view.update();
    expect(button('Confirm import')?.disabled).toBe(true);
    await preview();
    await click(button('Confirm import'));
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toHaveLength(1);
  } finally { await view.close(); }
});

async function chooseTarget(name: string) {
  const target = document.querySelector<HTMLElement>('[aria-labelledby="import-target-label"]')!;
  await act(async () => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role=option]')].find(el => el.textContent?.trim() === name)!);
}

it.each(['history', 'target', 'mode', 'selection'] as const)('asks again after a change of %s', async change => {
  const view = await askAgain();
  try {
    if (change === 'history') {
      view.fake.respond('import_candidates', { items: [{ ...view.earlier, imports: [{ ...view.earlier.imports[0], at: 'later' }] }] });
      await view.update();
    } else if (change === 'target') {
      await chooseTarget('Other');
    } else if (change === 'mode') {
      await click(checkbox('Continue the same session'));
    } else {
      await click(input('Earlier')!);
      await click(input('Earlier')!);
    }
    await preview();
    expect(button('Import 1 session')?.disabled).toBe(false);
    await click(button('Import 1 session'));
    expect(button('Confirm import')).toBeTruthy();
    expect(view.fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toEqual([]);
  } finally { await view.close(); }
});

it('removes selected unavailable rows on refresh and submits the remaining session', async () => {
  const view = await open({ import_candidates: { items: ['Moved', 'Empty', 'Ready'].map(row) } });
  try {
    await click(button('Select shown'));
    await preview();
    view.fake.respond('import_candidates', { items: [{ ...row('Moved'), cwdExists: false }, { ...row('Empty'), sizeBytes: 0 }, row('Ready')] });
    await view.update();
    expect(input('Moved')).toMatchObject({ checked: false, disabled: true });
    expect(input('Empty')).toMatchObject({ checked: false, disabled: true });
    expect(document.querySelector('tbody')?.textContent).toContain('folder is gone');
    expect(document.querySelector('tbody')?.textContent).toContain('no transcript');
    await preview();
    await click(button('Import 1 session'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({ items: [{ sourceId: 'one', sessionId: 'Ready' }] }));
  } finally { await view.close(); }
});

it('keeps selection controls labelled and disabled during a page read', async () => {
  const view = await open();
  try {
    let finish!: (value: unknown) => void;
    view.fake.respond('import_candidates', () => new Promise(resolve => { finish = resolve; }));
    await click(button('Next sessions'));
    expect(input('First')?.getAttribute('aria-disabled')).toBe('true');
    expect(button('Select shown')?.getAttribute('aria-disabled')).toBe('true');
    await click(input('First')!);
    await click(button('Select shown'));
    expect(button('Import 0 sessions')?.disabled).toBe(true);
    await act(async () => finish({ items: [row('Second')] }));
  } finally { await view.close(); }
});

it.each([['folder_gone', 'Sessions with an unavailable working directory were removed from the selection.'], ['wide_cwd', 'Lost session · Directory refused']])('rechecks a batch refused for %s, says so and previews the surviving selection before retry', async (kind, words) => {
  const view = await open({ import_candidates: { items: [{ ...row('Lost'), title: 'Lost session' }, row('Kept')] } });
  try {
    await click(button('Select shown'));
    await preview();
    view.fake.respond('import_run', { ok: false, error: { code: 'invalid_input', message: kind === 'wide_cwd' ? 'folder_refused' : kind } });
    view.fake.respond('import_preview', ({ items }: { items: { sessionId: string }[] }) => ({
      warnings: items.some(item => item.sessionId === 'Lost') ? [{ sessionId: 'Lost', kind, detail: 'Directory refused' }] : [],
    }));
    await click(button('Import 2 sessions'));
    await preview();
    expect(input('Lost session')).toMatchObject({ checked: false, disabled: true });
    expect(document.querySelector('.import-footer')?.textContent).toContain(words);
    expect(document.querySelector('tbody')?.textContent?.includes('folder is gone'), 'the row counts as missing').toBe(kind === 'folder_gone');
    await preview();
    view.fake.respond('import_run', { importIds: ['job'] });
    await click(button('Import 1 session'));
    for (const id of ['import_preview', 'import_run']) {
      expect(view.fake.invoke.mock.calls.filter(([name]) => name === id).at(-1)?.[1].items)
        .toEqual([{ sessionId: 'Kept', sourceId: 'one' }]);
    }
  } finally { await view.close(); }
});

it('refuses a session for one target with the reason, and imports it into another', async () => {
  const warning = { sessionId: 'home', kind: 'wide_cwd', detail: DIRECTORY_REFUSALS.folder_refused };
  const view = await open({
    import_candidates: { items: [{ ...row('home'), title: 'Session at home' }, row('Beside')] },
    import_targets: { profiles: [
      { id: 'own', name: 'Sandboxed', own: true, colour: '' }, { id: 'other', name: 'Open', own: false, colour: '' },
    ] },
    import_preview: ({ items, targetProfileId }: { items: { sessionId: string }[]; targetProfileId: string }) => ({
      warnings: targetProfileId === 'own' && items.some(item => item.sessionId === 'home') ? [warning] : [],
    }),
  });
  const footer = () => document.querySelector('.import-footer')?.textContent;
  try {
    await click(button('Select shown'));
    await preview();
    const explanation = 'Session at home · ' + warning.detail;
    expect(input('Session at home'), 'the refused session').toMatchObject({ checked: false, disabled: true });
    expect(document.querySelector('tbody')?.textContent, 'the refused row').not.toContain('folder is gone');
    expect(note('Session at home'), 'why the row is disabled').toBe('target profile refuses the folder');
    expect(announced(), 'the announcement').toEqual([REFUSED_NOTE]);
    expect(footer(), 'the reason beside the title').toContain(explanation);
    expect(footer(), 'the refused session counts as missing').not.toContain('unavailable');
    await preview();
    expect(footer(), 'the reason after the preview of the other session').toContain(explanation);
    expect(button('Import 1 session')?.disabled, 'the other session can be imported').toBe(false);

    await chooseTarget('Open');
    expect(input('Session at home'), 'the session for another target').toMatchObject({ checked: false, disabled: false });
    expect(note('Session at home'), 'the row for another target').toBeUndefined();
    expect(footer(), 'the reason of the earlier target').not.toContain('Session at home');
    await click(input('Session at home')!);
    await preview();
    await click(button('Import 2 sessions'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({
      targetProfileId: 'other', items: [{ sourceId: 'one', sessionId: 'Beside' }, { sourceId: 'one', sessionId: 'home' }],
    }));
    expect(button('Import 0 sessions'), 'the submitted sessions left the selection').toBeTruthy();
  } finally { await view.close(); }
});

const refusing = (...ids: string[]) => ({ items }: { items: { sessionId: string }[] }) => ({
  warnings: items.filter(item => ids.includes(item.sessionId)).map(({ sessionId }) => ({ sessionId, kind: 'wide_cwd', detail: 'Directory refused' })),
});

it.each(['/elsewhere', '/work'])('asks again for a refused session that a new read lists with the directory %s, and leaves the choice to the user', async cwd => {
  const view = await open({ import_candidates: { items: [row('Home'), row('Beside')] }, import_preview: refusing('Home') });
  try {
    await click(button('Select shown'));
    await preview();
    expect(input('Home'), 'the refused session').toMatchObject({ checked: false, disabled: true });
    view.fake.respond('import_preview', { warnings: [] });
    view.fake.respond('import_candidates', { items: [{ ...row('Home'), cwd }, row('Beside')] });
    await view.update();
    await preview();
    expect(input('Home'), 'the session after the read').toMatchObject({ checked: false, disabled: false });
    expect(input('Beside')?.checked, 'the other session').toBe(true);
    expect(document.querySelector('.import-footer')?.textContent, 'the reason of the earlier refusal').not.toContain('Directory refused');
    await click(input('Home')!);
    await preview();
    await click(button('Import 2 sessions'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({ items: ['Beside', 'Home'].map(sessionId => ({ sourceId: 'one', sessionId })) }));
  } finally { await view.close(); }
});

it('drops the reason of a refused session with its source', async () => {
  const rows = [row('Home'), { ...row('Beside'), sourceId: 'two' }];
  const view = await open({
    import_candidates: ({ sourceIds }: { sourceIds: string[] }) => ({ items: rows.filter(({ sourceId }) => sourceIds.includes(sourceId)) }),
    import_preview: refusing('Home'),
  });
  const footer = () => document.querySelector('.import-footer')?.textContent;
  try {
    await click(input('Home')!);
    await preview();
    expect(footer(), 'the reason of a listed session').toContain('Home · Directory refused');
    await click(checkbox('one'));
    await preview();
    expect(input('Home'), 'the row of the excluded source').toBeNull();
    expect(footer(), 'the reason without its row').not.toContain('Directory refused');
  } finally { await view.close(); }
});

it('announces missing and refused sessions of one batch', async () => {
  const view = await open({
    import_candidates: { items: ['Home', 'Lost', 'Ready'].map(row) },
    import_preview: (input: { items: { sessionId: string }[] }) => ({ warnings: [
      ...refusing('Home')(input).warnings, ...refusing('Lost')(input).warnings.map(warning => ({ ...warning, kind: 'folder_gone' })),
    ] }),
  });
  try {
    await click(button('Select shown'));
    await preview();
    await preview();
    expect(announced(), 'the announcement').toEqual(['Sessions with an unavailable working directory were removed from the selection. ' + REFUSED_NOTE]);
    expect(['Home', 'Lost', 'Ready'].map(note), 'the notes of the rows').toEqual(['target profile refuses the folder', 'folder is gone', undefined]);
    await click(button('Import 1 session'));
    expect(view.fake.invoke).toHaveBeenCalledWith('import_run', expect.objectContaining({ items: [{ sourceId: 'one', sessionId: 'Ready' }] }));
  } finally { await view.close(); }
});

it('lists the warnings about the selection before a page of refusals', async () => {
  const refused = Array.from({ length: 10 }, (_, i) => 'Refused ' + i);
  const view = await open({
    import_candidates: { items: [...refused, 'Ready'].map(row) },
    import_preview: (input: { items: { sessionId: string }[] }) => ({ warnings: [
      ...refusing(...refused)(input).warnings, { sessionId: 'Ready', kind: 'account_differs', detail: 'Another account' },
    ] }),
  });
  const shown = () => [...document.querySelectorAll('[aria-label="Preview warnings"] p')].map(el => el.textContent);
  try {
    await click(button('Select shown'));
    await preview();
    await preview();
    expect(shown(), 'the first page').toEqual(['Ready · Another account', ...refused.slice(0, 9).map(title => title + ' · Directory refused')]);
    await click(button('Next warnings'));
    expect(shown(), 'the next page').toEqual(['Refused 9 · Directory refused']);
  } finally { await view.close(); }
});

it('waits for the history read and recovers from its failure with Retry scan', async () => {
  const view = await open();
  try {
    await click(input('First')!);
    await preview();
    let reject!: (error: Error) => void;
    view.fake.respond('import_log', () => new Promise((_resolve, fail) => { reject = fail; }));
    await view.update();
    await preview();
    expect(button('Import 1 session').disabled, 'history read in progress').toBe(true);
    await act(async () => reject(new Error('History unavailable.')));
    await click(button('Next sessions'));
    await preview();
    expect(button('Import 1 session').disabled, 'history read failed').toBe(true);
    view.fake.respond('import_log', { rows: [] });
    await click(button('Retry scan'));
    await preview();
    expect(button('Import 1 session').disabled, 'history and candidates reconciled').toBe(false);
  } finally { await view.close(); }
});

it('keeps deselected transcripts out when their source is checked again before the scan completes', async () => {
  const view = await open();
  try {
    await click(input('First')!);
    view.fake.respond('import_candidates', () => new Promise(() => {}));
    await click(checkbox('one'));
    view.fake.respond('import_candidates', { items: [row('First')] });
    await click(checkbox('one'));
    await preview();
    expect(input('First')?.checked).toBe(false);
    expect(button('Import 0 sessions')?.disabled).toBe(true);
  } finally { await view.close(); }
});
