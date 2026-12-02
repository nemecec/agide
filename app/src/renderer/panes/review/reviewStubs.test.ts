// @vitest-environment jsdom
import { createElement, type ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, render, type Rendered } from '../../testing/render';
import { ChangesetThreads } from './ChangesetThreads';
import { DiffFileView } from './DiffFileView';
import { FileList } from './FileList';
import { FindingZone } from './FindingZone';
import { HunkHeaderZone } from './HunkHeaderZone';
import { detailFixture, fileRecord, hunkRecord, reportRecord, threadRecord } from './reviewFixtures';
import { ThreadComposer } from './ThreadComposer';
import { ThreadZone } from './ThreadZone';

/**
 * The review components that w-review-ui builds, with the props of the contract. Until it builds them each renders nothing
 * and calls none of its handlers. w-review-ui replaces each row with the tests of the real component and deletes this file.
 */

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const detail = detailFixture();
const finding = reportRecord().findings[0]!;
const handlers = { onAction: vi.fn(async () => undefined), onCreate: vi.fn(async () => undefined), onSelect: vi.fn(), onFlaggedOnly: vi.fn(), onMarkSeen: vi.fn(), onChange: vi.fn(), onSave: vi.fn(), onCancel: vi.fn(), onChanged: vi.fn() };

const cases: readonly [string, ComponentType<never>, object][] = [
  ['ChangesetThreads', ChangesetThreads, { threads: [threadRecord()], interactive: true, agent: 'worker', onAction: handlers.onAction, onCreate: handlers.onCreate }],
  ['DiffFileView', DiffFileView, { detail, file: fileRecord(0, 'src/form.ts'), hunks: [hunkRecord(0, 0, ' keep\n+new')], report: reportRecord(), threads: [threadRecord()], interactive: true, sincePrevious: false, onChanged: handlers.onChanged }],
  ['FileList', FileList, { detail, selected: 0, flaggedOnly: false, editedPaths: ['src/form.ts'], onSelect: handlers.onSelect, onFlaggedOnly: handlers.onFlaggedOnly }],
  ['FindingZone', FindingZone, { finding, author: 'reviewer' }],
  ['HunkHeaderZone', HunkHeaderZone, { hunk: hunkRecord(0, 0, ' keep\n+new'), seen: false, findingCount: 1, interactive: true, onMarkSeen: handlers.onMarkSeen }],
  ['ThreadComposer', ThreadComposer, { label: 'Comment', initialText: 'text', onChange: handlers.onChange, onSave: handlers.onSave, onCancel: handlers.onCancel }],
  ['ThreadZone', ThreadZone, { thread: threadRecord(), interactive: true, agent: 'worker', onAction: handlers.onAction }],
];

describe('the review components not built yet', () => {
  it.each(cases)('%s renders nothing for its props and calls no handler', async (name, component, props) => {
    rendered = await render(createElement(component as ComponentType<object>, props));
    await flush();
    expect(rendered.container.childNodes.length, `${name} adds no node`).toBe(0);
    for (const [handler, mock] of Object.entries(handlers)) expect(mock, `${name} did not call ${handler}`).not.toHaveBeenCalled();
  });
});
