// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../../core/tree/types';
import { installFakeApi } from '../../testing/fakeApi';

const { summaryMenuEntries } = await import('./summaryMenu');
const { currentSummaryRun, resetSummaryRuns } = await import('./summaryRuns');

const leaf = (surfaceType: string, surfaceId = 's1'): TreeNode => ({ id: `leaf-${surfaceId}`, kind: 'leaf', parentId: 'f', title: 'l', order: 0, surfaceType, surfaceId }) as TreeNode;
const folder: TreeNode = { id: 'f', kind: 'folder', parentId: null, title: 'f', order: 0 } as TreeNode;

afterEach(() => resetSummaryRuns());

describe('summaryMenuEntries', () => {
  it('offers "Summarize" for a session leaf and for nothing else', () => {
    expect(summaryMenuEntries(leaf('claude-session')).map((entry) => entry.label), 'the entry of a session leaf').toEqual(['Summarize']);
    expect(summaryMenuEntries(leaf('browser-tab')), 'a browser tab').toEqual([]);
    expect(summaryMenuEntries(leaf('note')), 'a note').toEqual([]);
    expect(summaryMenuEntries(folder), 'a folder').toEqual([]);
  });

  it('runs session_summarize for the session of the leaf', async () => {
    const fake = installFakeApi({ session_summarize: { sessionId: 's9' } });
    summaryMenuEntries(leaf('claude-session', 's9'))[0]?.run();
    await vi.waitFor(() => expect(fake.invoke, 'the command of the record with the session id').toHaveBeenCalledWith('session_summarize', { sessionId: 's9' }));
  });

  it('shows the entry disabled while a run of the session goes on', async () => {
    let finish: (value: unknown) => void = () => undefined;
    installFakeApi({ session_summarize: () => new Promise((resolve) => (finish = resolve)) });
    summaryMenuEntries(leaf('claude-session', 's1'))[0]?.run();
    expect(summaryMenuEntries(leaf('claude-session', 's1'))[0], 'disabled with its running label').toMatchObject({ label: 'Summarizing…', disabled: true });
    expect(summaryMenuEntries(leaf('claude-session', 's2'))[0], 'another session is not affected').toMatchObject({ label: 'Summarize', disabled: false });
    finish({});
    await vi.waitFor(() => expect(currentSummaryRun('s1').running, 'the run ended').toBe(false));
    expect(summaryMenuEntries(leaf('claude-session', 's1'))[0]?.disabled, 'enabled again').toBe(false);
  });
});
