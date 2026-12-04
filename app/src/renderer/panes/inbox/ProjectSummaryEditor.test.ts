// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ProjectSummaryEditor } from './ProjectSummaryEditor';
import * as inbox from './useInbox';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.restoreAllMocks();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function mount(summary: string | undefined, responders: Record<string, unknown> = {}) {
  fake = installFakeApi({ inbox_set_project_summary: {}, ...responders });
  rendered = await render(createElement(ProjectSummaryEditor, { project: { id: 'p1', name: 'Billing', ...(summary === undefined ? {} : { summary }) } as never }));
}

describe('ProjectSummaryEditor', () => {
  it('shows only the Edit button until it is asked to edit, then starts from the saved summary', async () => {
    await mount('Old');
    expect(byId('inbox-project-summary-input'), 'no field yet').toBeNull();
    await click(byId('inbox-project-summary-edit')!);
    expect((byId('inbox-project-summary-input') as HTMLTextAreaElement).value, 'the saved text').toBe('Old');
  });

  it('starts empty for a project without a summary', async () => {
    await mount(undefined);
    await click(byId('inbox-project-summary-edit')!);
    expect((byId('inbox-project-summary-input') as HTMLTextAreaElement).value, 'empty field').toBe('');
  });

  it('saves the trimmed text, announces it and closes the editor', async () => {
    const announce = vi.spyOn(inbox, 'announceProjectSummarySaved');
    await mount('Old');
    await click(byId('inbox-project-summary-edit')!);
    await setValue(byId('inbox-project-summary-input') as HTMLTextAreaElement, '  New text \n');
    await click(byId('inbox-project-summary-save')!);
    expect(fake.invoke, 'the command input').toHaveBeenCalledWith('inbox_set_project_summary', { folderId: 'p1', summary: 'New text' });
    expect(announce, 'the panes learn of the save').toHaveBeenCalledTimes(1);
    expect(byId('inbox-project-summary-editor'), 'the editor closed').toBeNull();
  });

  it('sends null for an empty text so the summary is removed', async () => {
    await mount('Old');
    await click(byId('inbox-project-summary-edit')!);
    await setValue(byId('inbox-project-summary-input') as HTMLTextAreaElement, '   ');
    await click(byId('inbox-project-summary-save')!);
    expect(fake.invoke, 'null clears').toHaveBeenCalledWith('inbox_set_project_summary', { folderId: 'p1', summary: null });
  });

  it('keeps the editor and the text when the save fails, and announces nothing', async () => {
    const announce = vi.spyOn(inbox, 'announceProjectSummarySaved');
    await mount('Old', { inbox_set_project_summary: { ok: false, error: { code: 'failed', message: 'Disk full' } } });
    await click(byId('inbox-project-summary-edit')!);
    await setValue(byId('inbox-project-summary-input') as HTMLTextAreaElement, 'Draft');
    await click(byId('inbox-project-summary-save')!);
    expect(rendered!.container.textContent, 'the failure shows').toContain('Disk full');
    expect((byId('inbox-project-summary-input') as HTMLTextAreaElement).value, 'the draft stays').toBe('Draft');
    expect(announce, 'no announcement').not.toHaveBeenCalled();
  });

  it('drops the draft on Cancel', async () => {
    await mount('Old');
    await click(byId('inbox-project-summary-edit')!);
    await setValue(byId('inbox-project-summary-input') as HTMLTextAreaElement, 'Draft');
    const cancel = [...rendered!.container.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!;
    await click(cancel);
    expect(byId('inbox-project-summary-input'), 'the editor closed').toBeNull();
    expect(fake.invoke, 'nothing saved').not.toHaveBeenCalledWith('inbox_set_project_summary', expect.anything());
  });
});
