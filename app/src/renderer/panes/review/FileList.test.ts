// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { FileList, visibleFiles, type FileListProps } from './FileList';
import { changesetRecord, detailFixture, fileRecord, hex, reasonRecord, reportRecord, threadRecord } from './reviewFixtures';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="review-file-row"]')];

async function mount(detail = detailFixture(), extra: Partial<FileListProps> = {}) {
  const onSelect = vi.fn();
  const onFlaggedOnly = vi.fn();
  rendered = await render(createElement(FileList, { detail, selected: 0, flaggedOnly: false, editedPaths: [], onSelect, onFlaggedOnly, ...extra }));
  return { onSelect, onFlaggedOnly };
}

describe('FileList', () => {
  it('lists each file with its status, counts and unseen hunks, names the selected one, and selects on a click', async () => {
    const { onSelect } = await mount();
    expect(rows().map((row) => row.getAttribute('data-file')), 'both files in order').toEqual(['0', '1']);
    expect(rows()[0]!.textContent, 'status, counts and unseen hunks').toContain('Modified');
    expect(rows()[0]!.textContent).toContain('+2 -1');
    expect(rows()[0]!.textContent).toContain('1 not seen');
    expect(rows()[0]!.querySelector('button')!.getAttribute('aria-current'), 'the selected file').toBe('true');
    expect(rows()[1]!.querySelector('button')!.getAttribute('aria-current'), 'the other one is not').toBeNull();
    await click(rows()[1]!.querySelector('button')!);
    expect(onSelect.mock.calls, 'the index of the clicked file').toEqual([[1]]);
  });

  it('shows the path as text and says when the name holds unusual characters', async () => {
    await mount(detailFixture({ files: [fileRecord(0, 'src/<b>x</b>\u202E.ts', { oddName: true })] }));
    expect(rows()[0]!.textContent, 'the path as characters with the override escaped').toContain('src/<b>x</b>\\u{202E}.ts');
    expect(document.querySelector('b'), 'no element came from the path').toBeNull();
    expect(rows()[0]!.textContent, 'the odd name is said').toContain('Unusual characters');
  });

  it('shows the highest rung of the reasons of a file, the flag, the open threads and the chip for the user edit', async () => {
    const detail = detailFixture({
      reasons: [reasonRecord('a', { subject: 'src/form.ts', minRung: 'C' }), reasonRecord('b', { subject: 'src/form.ts', minRung: 'D' })],
      threads: [threadRecord(), threadRecord({ id: 'th_00000000000b', resolved: true }), threadRecord({ id: 'th_00000000000c', fileIdx: 1 })],
    });
    await mount(detail, { editedPaths: ['src/rules.ts'] });
    const [form, rules] = rows();
    expect(form!.textContent, 'the highest rung').toContain('Rung D');
    expect(byId('review-file-flagged')!.closest('li'), 'the flag is on the first file').toBe(form);
    expect(form!.querySelector('[data-testid="review-file-threads"]')!.textContent, 'one open thread, the resolved one is not counted').toBe('1 comment');
    expect(rules!.querySelector('[data-testid="review-file-edited"]')!.textContent, 'the chip says whose edit it is').toBe('You edited this file');
    expect(form!.querySelector('[data-testid="review-file-edited"]'), 'the other file has no chip').toBeNull();
  });

  it('shows a seen file as seen', async () => {
    await mount(detailFixture({ seen: { summaryHash: hex(7), summary: false, files: [{ idx: 0, seen: true, unseenHunks: 0 }, { idx: 1, seen: false, unseenHunks: 0 }], hunks: [] } }));
    expect(rows()[0]!.textContent, 'seen').toContain('Seen');
    expect(rows()[1]!.textContent, 'a file without hunks that is not seen').toContain('Not seen');
  });
});

describe('the flagged filter at rung D', () => {
  const atD = (extra: Parameters<typeof detailFixture>[0] = {}) => detailFixture({ changeset: changesetRecord({ rung: 'D' }), reasons: [reasonRecord('a', { subject: 'src/rules.ts' })], ...extra });

  it('shows the switch only at rung D and lists the flagged files only while it is on', async () => {
    const { onFlaggedOnly } = await mount(atD(), { flaggedOnly: true });
    expect(rows().map((row) => row.getAttribute('data-file')), 'only the flagged file').toEqual(['1']);
    await click(byId('review-flagged-only')!);
    expect(onFlaggedOnly.mock.calls, 'turned off').toEqual([[false]]);
    await rendered!.unmount();
    await mount(detailFixture());
    expect(byId('review-flagged-only'), 'no switch at rung C').toBeNull();
  });

  it('lists every file with the filter off, and says when nothing is flagged', async () => {
    await mount(atD(), { flaggedOnly: false });
    expect(rows(), 'both files').toHaveLength(2);
    await rendered!.unmount();
    await mount(atD({ reasons: [] }), { flaggedOnly: true });
    expect(byId('review-no-files')!.textContent, 'the empty state').toBe('No file is flagged.');
  });

  it('says that a changeset without files changes none', async () => {
    await mount(detailFixture({ files: [] }));
    expect(byId('review-no-files')!.textContent, 'no files').toBe('This changeset changes no file.');
  });

  it('computes the visible files', () => {
    const detail = atD({ report: reportRecord() });
    expect(visibleFiles(detail, true).map((file) => file.idx), 'the finding flags the first file, the reason the second').toEqual([0, 1]);
    expect(visibleFiles(detailFixture(), true), 'the filter applies at rung D only').toHaveLength(2);
  });
});
