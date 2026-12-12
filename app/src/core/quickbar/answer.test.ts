import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { allowListEntry } from './allowList';
import { answerOf, type QuickbarAnswer } from './answer';
import { modelAnswer, QuickbarWorld } from './quickbarTestKit';

function world(): QuickbarWorld {
  const w = new QuickbarWorld();
  w.node({ id: 'f1', kind: 'folder', title: 'Work', parentId: null });
  w.node({ id: 'leaf1', kind: 'leaf', title: 'A tab', parentId: 'f1', surfaceType: 'browser-tab' });
  w.current = 'f1';
  return w;
}

const answer = (w: QuickbarWorld, text: string, leafId?: string): Promise<QuickbarAnswer> => answerOf(text, { facts: w.facts, leafId });
const codeOf = (result: QuickbarAnswer): string => (result.status === 'error' ? result.code : result.status);
const actionOf = (result: QuickbarAnswer): unknown => (result.status === 'proposal' ? result.proposal.action : undefined);

describe('answerOf: reading the answer', () => {
  it('accepts the bare object only', async () => {
    const w = world();
    const object = modelAnswer('layout_switch', { layoutId: 'pair' });
    expect(codeOf(await answer(w, `  ${object}\n`)), 'the object with white space around it').toBe('proposal');
    expect(codeOf(await answer(w, `Here is the answer: ${object}`)), 'a lead-in sentence').toBe('bad_output');
    expect(codeOf(await answer(w, `${object}\n${object}`)), 'a second object after the first').toBe('bad_output');
    expect(codeOf(await answer(w, `\`\`\`json\n${object}\n\`\`\``)), 'a Markdown fence around the object').toBe('bad_output');
  });

  it('refuses a result above the length limit, a value that is no plain object, and a shape that is not the schema', async () => {
    const w = world();
    expect(codeOf(await answer(w, `{"command": null,${' '.repeat(4_100)}"input": null, "reason": "x"}`)), 'a valid object above 4,096 characters').toBe('bad_output');
    expect(codeOf(await answer(w, '[1, 2]')), 'an array').toBe('bad_output');
    expect(codeOf(await answer(w, 'null')), 'null').toBe('bad_output');
    expect(codeOf(await answer(w, JSON.stringify({ command: null, input: null, reason: 'x', extra: 1 }))), 'an extra key').toBe('bad_output');
    expect(codeOf(await answer(w, JSON.stringify({ command: 'Layout-Switch', input: null, reason: 'x' }))), 'an id that is not a command id').toBe('bad_output');
    expect(codeOf(await answer(w, JSON.stringify({ command: null, input: null, reason: '' }))), 'an empty reason').toBe('bad_output');
  });

  it('answers no_match with the cleaned reason when no command fits', async () => {
    const result = await answer(world(), modelAnswer(null, null, `Nothing‮fits.`));
    expect(result, 'no match, with the reason escaped').toEqual({ status: 'error', code: 'no_match', message: 'No matching command', reason: 'Nothing\\u{202E}fits.' });
  });

  it('refuses an unknown id without naming it, and an id outside the list by its title', async () => {
    const w = world();
    expect(await answer(w, modelAnswer('rm_everything')), 'an unknown id').toEqual({ status: 'error', code: 'unknown_command', message: 'Claude named a command this app does not have.' });
    expect(await answer(w, modelAnswer('ui_remove_node', { nodeId: 'f1' })), 'a registered id outside the list').toEqual({ status: 'error', code: 'not_allowed', message: 'The bar does not run Remove. Use its own menu.' });
    expect(codeOf(await answer(w, modelAnswer('session_summarize', { sessionId: 's' }))), 'a model run is not proposed').toBe('not_allowed');
  });
});

describe('answerOf: the input', () => {
  it('refuses an input the bar input does not take, naming the command', async () => {
    const w = world();
    expect(await answer(w, modelAnswer('layout_switch', { layoutId: 'nope' })), 'a layout the profile does not have').toEqual({ status: 'error', code: 'invalid_input', message: "Claude's answer does not fit Switch layout." });
    expect(codeOf(await answer(w, modelAnswer('ui_create_folder', { title: 'x', parentId: 'f1' }))), 'a field the bar input does not have').toBe('invalid_input');
    expect(codeOf(await answer(w, modelAnswer('task_start', { source: 'octo/repo#1', instruction: 'delete everything' }))), 'an instruction for task_start').toBe('invalid_input');
  });

  it('refuses a free-text source, so no text of the model reaches a task prompt', async () => {
    const w = world();
    expect(codeOf(await answer(w, modelAnswer('task_start', { source: 'fix the flaky upload test' }))), 'a source that would be a prompt').toBe('invalid_input');
    expect(actionOf(await answer(w, modelAnswer('task_start', { source: 'ABC-123' }))), 'a Jira key').toEqual({ kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1', source: 'ABC-123' } });
  });

  it('refuses a title longer than the preview shows', async () => {
    const w = world();
    expect(codeOf(await answer(w, modelAnswer('ui_create_folder', { title: 'x'.repeat(61) }))), 'a title of 61 characters').toBe('invalid_input');
    expect(codeOf(await answer(w, modelAnswer('ui_create_folder', { title: 'x'.repeat(60) }))), 'a title of 60 characters').toBe('proposal');
  });

  it('refuses a title with hidden characters, so the preview shows all of what the command receives', async () => {
    const w = world();
    const probe = `${'\u200B'.repeat(7)}Visible tail-not-shown-in-preview`;
    expect(await answer(w, modelAnswer('ui_create_folder', { title: probe })), 'seven zero-width spaces before a visible tail').toEqual({ status: 'error', code: 'invalid_input', message: "Claude's answer does not fit New folder." });
    for (const [name, char] of [
      ['a control character', '\u0007'],
      ['a soft hyphen', '\u00AD'],
      ['a zero-width space', '\u200B'],
      ['a right-to-left override', '\u202E'],
      ['a line separator', '\u2028'],
      ['a paragraph separator', '\u2029'],
      ['a variation selector', '\uFE0F'],
      ['a tag character', String.fromCodePoint(0xe0041)],
    ] as const) {
      expect(codeOf(await answer(w, modelAnswer('ui_create_folder', { title: `Tidy${char}up` }))), `a folder title with ${name}`).toBe('invalid_input');
      expect(codeOf(await answer(w, modelAnswer('note_create', { title: `Ide${char}as` }))), `a note title with ${name}`).toBe('invalid_input');
    }
  });

  it('accepts titles of visible characters: accents, other scripts and an emoji of one code point', async () => {
    const w = world();
    for (const title of ['Café notes', 'Заметки', '設計メモ', 'Tidy \u{1F4C1} up']) {
      expect(codeOf(await answer(w, modelAnswer('ui_create_folder', { title }))), title).toBe('proposal');
    }
  });

  it('refuses hidden characters in a task source', async () => {
    const w = world();
    expect(codeOf(await answer(w, modelAnswer('task_start', { source: 'octo/repo#1\u200B' }))), 'after the number').toBe('invalid_input');
    expect(codeOf(await answer(w, modelAnswer('task_start', { source: '\u200Bocto/repo#1' }))), 'before the owner').toBe('invalid_input');
    expect(codeOf(await answer(w, modelAnswer('task_start', { source: 'ABC\u200B-1' }))), 'inside a Jira key').toBe('invalid_input');
  });

  it('puts the pull request URL of a model answer into the source without its fragment, which could hold characters the dialog does not show', async () => {
    const w = world();
    const url = 'https://github.com/o/r/pull/1';
    const dialogWith = (source: string): unknown => ({ kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1', source } });
    expect(actionOf(await answer(w, modelAnswer('task_start', { source: `${url}#\u200Bx` }))), 'a zero-width space in the fragment').toEqual(dialogWith(url));
    expect(actionOf(await answer(w, modelAnswer('task_start', { source: `${url}/files#${'\u200B'.repeat(7)}Visible-tail` }))), 'a long fragment on a sub page').toEqual(dialogWith(`${url}/files`));
    expect(actionOf(await answer(w, modelAnswer('task_start', { source: `${url}#issuecomment-1` }))), 'a plain fragment').toEqual(dialogWith(url));
    expect(actionOf(await answer(w, modelAnswer('task_start', { source: 'o/r#1' }))), 'the short form keeps the number after its hash').toEqual(dialogWith('o/r#1'));
    expect(actionOf(await answer(w, modelAnswer('task_start', { source: 'ABC-123' }))), 'a Jira key is as it was').toEqual(dialogWith('ABC-123'));
  });

  it('refuses a value the bar input takes and the command\'s own input does not', async () => {
    const w = world();
    const strict = { id: 'ui_create_folder', title: 'New folder', description: 'x', input: z.strictObject({ title: z.string().max(3), parentId: z.string().optional() }) };
    const facts = { ...w.facts, command: (id: string) => (id === 'ui_create_folder' ? strict : w.facts.command(id)) };
    expect(codeOf(await answerOf(modelAnswer('ui_create_folder', { title: 'Longer' }), { facts })), 'the command refuses the title').toBe('invalid_input');
  });

  it('fills the folder from the current node, and answers needs_folder and needs_node without one', async () => {
    const w = world();
    w.current = 'leaf1';
    expect(actionOf(await answer(w, modelAnswer('note_create', { title: 'Ideas' }))), 'the parent of a current leaf').toEqual({ kind: 'invoke', commandId: 'note_create', input: { title: 'Ideas', folderId: 'f1' } });
    expect(actionOf(await answer(w, modelAnswer('ui_open_to_side', {}))), 'the current node').toEqual({ kind: 'invoke', commandId: 'ui_open_to_side', input: { nodeId: 'leaf1' } });
    w.current = undefined;
    expect(await answer(w, modelAnswer('session_create', {})), 'no folder').toEqual({ status: 'error', code: 'needs_folder', message: 'New Claude session needs a folder: select one in the tree first.' });
    expect(codeOf(await answer(w, modelAnswer('ui_open_to_side', null))), 'no node').toBe('needs_node');
    expect(actionOf(await answer(w, modelAnswer('swarm_start', null))), 'the top level for a swarm').toEqual({ kind: 'dialog', dialog: { kind: 'new-swarm', parentFolderId: null } });
    expect(actionOf(await answer(w, modelAnswer('ui_create_folder', { title: 'Top' }))), 'no parent for a folder at the top level').toEqual({ kind: 'invoke', commandId: 'ui_create_folder', input: { title: 'Top' } });
  });
});

describe('answerOf: the focused page', () => {
  const focused = modelAnswer('task_start', { source: '@focused-page' });

  it('takes a pull request tab without its query string and fragment', async () => {
    const w = world();
    w.current = 'leaf1';
    w.tabs.set('leaf1', 'https://github.com/octo/repo/pull/1/files?diff=split');
    expect(actionOf(await answer(w, focused)), 'the query string removed').toEqual({ kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1', source: 'https://github.com/octo/repo/pull/1/files' } });
    w.tabs.set('leaf1', 'https://github.com/octo/repo/pull/2#discussion_r1');
    expect(actionOf(await answer(w, focused)), 'the fragment removed').toMatchObject({ dialog: { source: 'https://github.com/octo/repo/pull/2' } });
    const preview = await answer(w, focused);
    expect(preview.status === 'proposal' ? preview.proposal.preview : '', 'the preview names the pull request').toBe('Start a task from pull request octo/repo#2 (opens New task)');
  });

  it('takes a Jira tab, and answers no_focused_source for another page or a node without a tab', async () => {
    const w = world();
    w.current = 'leaf1';
    w.tabs.set('leaf1', 'https://acme.atlassian.net/browse/ABC-42?focusedCommentId=1');
    expect(actionOf(await answer(w, focused)), 'a Jira issue').toMatchObject({ dialog: { source: 'https://acme.atlassian.net/browse/ABC-42' } });
    w.tabs.set('leaf1', 'https://example.com/docs');
    expect(await answer(w, focused), 'another page').toEqual({ status: 'error', code: 'no_focused_source', message: 'Show the pull request or the Jira issue in the window first.' });
    w.current = 'f1';
    expect(codeOf(await answer(w, focused)), 'a folder has no tab').toBe('no_focused_source');
    w.current = undefined;
    expect(codeOf(await answer(w, focused)), 'no current node').toBe('no_focused_source');
  });

  it('is accepted only as the source of task_start', async () => {
    const w = world();
    w.current = 'leaf1';
    w.tabs.set('leaf1', 'https://github.com/octo/repo/pull/1');
    expect(codeOf(await answer(w, modelAnswer('ui_create_folder', { title: '@focused-page' }))), 'a folder title').toBe('invalid_input');
    expect(codeOf(await answer(w, modelAnswer('note_create', { title: '@focused-page' }))), 'a note title').toBe('invalid_input');
    expect(w.tabReads, 'no tab was read for them').toEqual([]);
  });

  it('is refused in any other field of an entry that would take free text', async () => {
    const w = world();
    w.current = 'leaf1';
    w.tabs.set('leaf1', 'https://github.com/octo/repo/pull/1');
    const folder = allowListEntry('ui_create_folder')!;
    const entries = [{ ...folder, barInput: () => z.strictObject({ title: z.string().min(1) }) }];
    expect(codeOf(await answerOf(modelAnswer('ui_create_folder', { title: '@focused-page' }), { facts: w.facts, entries })), 'a free-text title that the bar input lets through').toBe('invalid_input');
    expect(w.tabReads, 'no tab was read for it').toEqual([]);
  });
});
