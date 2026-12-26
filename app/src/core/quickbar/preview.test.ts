import { describe, expect, it } from 'vitest';
import { allowListEntry } from './allowList';
import { answerOf } from './answer';
import { modelAnswer, QuickbarWorld } from './quickbarTestKit';

const RLO = String.fromCodePoint(0x202e);

function world(): QuickbarWorld {
  const w = new QuickbarWorld();
  w.node({ id: 'f1', kind: 'folder', title: `Work${RLO}gpj`, parentId: null });
  w.node({ id: 'leaf1', kind: 'leaf', title: 'Notes\u0007', parentId: 'f1', surfaceType: 'note' });
  w.layouts = [{ id: 'pair', title: `Pair${RLO}` }];
  return w;
}

const previewOf = (id: string, input: Record<string, unknown>, target: { folderId: string | null; nodeId?: string }, w = world()): string => allowListEntry(id)!.preview(input, target, w.facts);

describe('the preview of each entry', () => {
  it('task_start', () => {
    expect(previewOf('task_start', { source: 'https://github.com/octo/repo/pull/7' }, { folderId: null }), 'a pull request').toBe('Start a task from pull request octo/repo#7 (opens New task)');
    expect(previewOf('task_start', { source: 'ABC-1' }, { folderId: null }), 'a Jira key').toBe('Start a task from Jira ABC-1 (opens New task)');
  });

  it('task_start without a source names the folder like the session and swarm previews', () => {
    expect(previewOf('task_start', {}, { folderId: null }), 'the top level').toBe('New task in the top level (opens the dialog)');
    expect(previewOf('task_start', {}, { folderId: 'f1' }), 'the folder title, escaped').toBe('New task in Work\\u{202E}gpj (opens the dialog)');
  });

  it('session_create and swarm_start name the folder, escaped', () => {
    expect(previewOf('session_create', {}, { folderId: 'f1' }), 'the folder title').toBe('New Claude session in Work\\u{202E}gpj (opens the dialog)');
    expect(previewOf('swarm_start', {}, { folderId: null }), 'the top level').toBe('New swarm in the top level (opens the dialog)');
  });

  it('setup_open names the profile or the step', () => {
    expect(previewOf('setup_open', {}, { folderId: null }), 'the profile').toBe('Open Set up Work');
    expect(previewOf('setup_open', { step: 'login' }, { folderId: null }), 'a step').toBe('Open the setup step Sign in to Claude');
  });

  it('layout_switch names the layout title, escaped', () => {
    expect(previewOf('layout_switch', { layoutId: 'pair' }, { folderId: null }), 'the layout').toBe('Switch to the Pair\\u{202E} layout');
  });

  it('ui_create_folder and note_create show the title cut to the preview length and escaped', () => {
    expect(previewOf('ui_create_folder', { title: `a${RLO}b` }, { folderId: null }), 'a folder at the top level').toBe('New folder a\\u{202E}b in the top level');
    expect(previewOf('note_create', { title: 'x'.repeat(80) }, { folderId: 'f1' }), 'a long title').toBe(`New note ${'x'.repeat(59)}… in Work\\u{202E}gpj`);
    expect(previewOf('note_create', {}, { folderId: 'f1' }), 'no title').toBe('New note in Work\\u{202E}gpj');
  });

  it('ui_open_to_side names the node, escaped', () => {
    expect(previewOf('ui_open_to_side', {}, { folderId: 'f1', nodeId: 'leaf1' }), 'the node').toBe('Open Notes\\u{0007} to the side');
  });

  it('never takes the preview from the model: its text shows only as the cleaned reason', async () => {
    const w = world();
    w.current = 'f1';
    const result = await answerOf(modelAnswer('swarm_start', {}, `Run rm -rf now${RLO}`), { facts: w.facts });
    expect(result.status === 'proposal' ? [result.proposal.preview, result.proposal.reason] : [], 'the template and the reason').toEqual(['New swarm in Work\\u{202E}gpj (opens the dialog)', 'Run rm -rf now\\u{202E}']);
  });
});

it('retains the complete pull request number and marks a shortened repository', () => {
  expect(previewOf('task_start', { source: `owner/${'r'.repeat(100)}#1234` }, { folderId: null }), 'the number is intact and the cut is visible').toMatch(/…#1234 \(opens New task\)$/);
});
