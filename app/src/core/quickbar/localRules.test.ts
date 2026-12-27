import { QUICKBAR_ALLOW_LIST } from './allowList';
import { describe, expect, it } from 'vitest';
import type { QuickbarAnswer } from './answer';
import { askTextRefusal } from '../assistant/schemas';
import { assistantAnswer, localProposal } from './localRules';
import { QuickbarWorld } from './quickbarTestKit';

function world(): QuickbarWorld {
  const w = new QuickbarWorld();
  w.node({ id: 'f1', kind: 'folder', title: 'Work', parentId: null });
  w.current = 'f1';
  return w;
}

const local = (w: QuickbarWorld, text: string): Promise<QuickbarAnswer | undefined> => localProposal(text, { facts: w.facts });
const summary = (result: QuickbarAnswer | undefined): unknown =>
  result === undefined ? 'none' : result.status === 'error' ? result.code : { command: result.proposal.commandId, rule: result.proposal.rule, origin: result.proposal.origin, action: result.proposal.action };

describe('localProposal', () => {
  it('opens New task with the source for every pull request form', async () => {
    const w = world();
    for (const text of [
      'https://github.com/octo/repo/pull/7',
      'https://github.com/octo/repo/pull/7/files',
      'https://github.com/octo/repo/pull/7/commits',
      'https://github.com/octo/repo/pull/7/checks',
      'https://github.com/octo/repo/pull/7/changes',
      'https://github.com/octo/repo/pull/7#issuecomment-1',
      'octo/repo#7',
    ]) {
      expect(summary(await local(w, text)), text).toEqual({ command: 'task_start', rule: 'pull-request', origin: 'local', action: { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1', source: text } } });
    }
    expect(summary(await local(w, 'https://github.com/octo/repo/pull/7/files?diff=split')), 'a URL with a query string is no pull request').toBe('none');
  });

  it('opens New task for a Jira key and a Jira link, and leaves a lower-case key to the model', async () => {
    const w = world();
    expect(summary(await local(w, 'ABC-123')), 'a key').toMatchObject({ command: 'task_start', rule: 'jira' });
    expect(summary(await local(w, 'https://acme.atlassian.net/browse/ABC-123')), 'a link').toMatchObject({ command: 'task_start', rule: 'jira' });
    expect(summary(await local(w, 'abc-123')), 'a lower-case key').toBe('none');
  });

  it('matches the title of a command of the list with case, spaces and a trailing ellipsis folded', async () => {
    const w = world();
    expect(summary(await local(w, 'start a task')), 'the title in lower case').toMatchObject({ command: 'task_start', rule: 'command-title', action: { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1' } } });
    expect(summary(await local(w, 'New   Claude\tsession…')), 'runs of white space and a trailing ellipsis').toMatchObject({ command: 'session_create', rule: 'command-title' });
    expect(summary(await local(w, 'new note...')), 'three dots').toMatchObject({ command: 'note_create', rule: 'command-title', action: { kind: 'invoke', commandId: 'note_create', input: { folderId: 'f1' } } });
  });

  it('previews the title of task_start as New task in the current folder', async () => {
    const w = world();
    const proposal = await local(w, 'Start a task');
    expect(proposal?.status === 'proposal' ? proposal.proposal.preview : proposal, 'a folder is current').toBe('New task in Work (opens the dialog)');
    w.current = undefined;
    const top = await local(w, 'Start a task');
    expect(top?.status === 'proposal' ? top.proposal.preview : top, 'nothing is current').toBe('New task in the top level (opens the dialog)');
  });

  it('ranks an exact title ahead of an exact id in either entry order', async () => {
    const w = world();
    const facts = { ...w.facts, command: (id: string) => {
      const command = w.facts.command(id);
      return id === 'task_start' && command ? { ...command, title: 'setup_open' } : command;
    } };
    for (const entries of [QUICKBAR_ALLOW_LIST, [...QUICKBAR_ALLOW_LIST].reverse()]) {
      const result = await localProposal('SETUP_OPEN', { facts, entries });
      expect(summary(result), 'the named title opens its own task dialog, independent of registration order').toMatchObject({
        command: 'task_start', rule: 'command-title', action: { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1' } },
      });
    }
  });

  it('matches the id of a command of the list', async () => {
    expect(summary(await local(world(), 'SETUP_OPEN')), 'the id in capitals').toMatchObject({ command: 'setup_open', rule: 'command-id', action: { kind: 'invoke', commandId: 'setup_open', input: {} } });
  });

  it('answers needs_input with the hint of an entry whose bar input has a required field', async () => {
    const w = world();
    expect(await local(w, 'Switch layout'), 'layout_switch').toEqual({ status: 'error', code: 'needs_input', message: 'Switch layout needs the layout: type which one and press Enter.' });
    expect(await local(w, 'ui_create_folder'), 'ui_create_folder by id').toEqual({ status: 'error', code: 'needs_input', message: 'New folder needs a title: type it and press Enter.' });
  });

  it('answers not_allowed for the title or the id of a registered command outside the list', async () => {
    const w = world();
    expect(await local(w, 'remove'), 'a title').toEqual({ status: 'error', code: 'not_allowed', message: 'The bar does not run Remove. Use its own menu.' });
    expect(await local(w, 'task_delete'), 'an id').toEqual({ status: 'error', code: 'not_allowed', message: 'The bar does not run Delete a task. Use its own menu.' });
  });

  it('answers nothing for free text, and treats an entry whose command is not registered as absent', async () => {
    const w = world();
    expect(summary(await local(w, 'open the review of the setup folder')), 'free text').toBe('none');
    const facts = { ...w.facts, command: (id: string) => (id === 'task_start' ? undefined : w.facts.command(id)) };
    expect(await localProposal('octo/repo#7', { facts }), 'no task_start registered').toBeUndefined();
  });
});

describe('assistantAnswer', () => {
  it.each(['hello', 'x'.repeat(60), 'x'.repeat(61)])('previews valid text without changing its input', text => {
    const result = assistantAnswer(`  ${text}  `);
    expect(result, 'local assistant proposal with trimmed input').toMatchObject({ status: 'proposal', proposal: {
      commandId: 'assistant_ask', origin: 'local', rule: 'assistant',
      action: { kind: 'invoke', commandId: 'assistant_ask', input: { text } },
      preview: `Ask the assistant: ${text.length > 60 ? 'x'.repeat(60) : text}`,
    } });
  });
  it.each(['', 'a\nb', 'a\tb', 'a\u202eb', '!ls', '/clear', '#x', '@file', 'x'.repeat(2001)])('returns the core refusal for %j', text => {
    expect(assistantAnswer(text), 'refusal has the core reason').toMatchObject({ status: 'error', code: text === '' ? 'needs_input' : 'invalid_input', message: askTextRefusal(text) });
  });
});
