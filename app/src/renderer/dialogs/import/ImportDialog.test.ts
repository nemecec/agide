// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { DialogHost } from '../DialogHost';
import { closeDialog, openDialog } from '../dialogStore';

it('opens an import dialog and renders transcript text with hidden characters escaped', async () => {
  const fake = installFakeApi({
    import_sources: { sources: [{ sourceId: 's', kind: 'claude', folderName: 'Sample', sessionCount: 1 }] },
    import_candidates: { items: [{ sessionId: 'id', sourceId: 's', title: '<i>Text</i>\u202e', cwd: '/work', cwdExists: true,
      sizeBytes: 10, entrypoint: 'cli', lastActiveAt: '', accountFrom: 'folder', imports: [] }] },
    import_targets: { profiles: [] }, import_log: { rows: [] }, ui_list_tree: { nodes: [] },
    profile_list: { profiles: [] }, browser_views_suspend: { stills: [] }, browser_views_resume: {},
  });
  const view = await render(createElement(DialogHost));
  try {
    await act(async () => openDialog({ kind: 'import-sessions' }));
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('<i>Text</i>\\u{202E}');
    expect(document.querySelector('td i')).toBeNull();
    expect(fake.invoke).toHaveBeenCalledWith('import_candidates', { sourceIds: ['s'], query: '', hideImported: true, hideArchived: true }, expect.any(String));
  } finally {
    await act(async () => closeDialog());
    await view.unmount();
  }
});
