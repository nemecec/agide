import { describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../../core/commands/types';
import type { QuickbarAction, QuickbarProposal } from '../../core/quickbar/types';
import type { RendererApi } from '../../shared/ipc';
import { runProposal } from './runProposal';

const proposalOf = (commandId: string, action: QuickbarAction): QuickbarProposal => ({ proposalId: 'qp_1', commandId, origin: 'local', preview: 'p', action });

function rig(answer: () => Promise<CommandResult> = async () => ({ ok: true, value: {} })) {
  const invoke = vi.fn(answer);
  const openDialog = vi.fn();
  const api = { invoke, listCommands: async () => [], subscribe: () => () => undefined } as unknown as RendererApi;
  return { invoke, openDialog, deps: { api: () => api, openDialog } };
}

describe('runProposal', () => {
  it('calls the command of an invoke action once with its input and reports no failure', async () => {
    const { invoke, openDialog, deps } = rig();
    const failure = await runProposal(proposalOf('layout_switch', { kind: 'invoke', commandId: 'layout_switch', input: { layoutId: 'pair' } }), deps);
    expect(failure, 'ran').toBeUndefined();
    expect(invoke.mock.calls, 'one invoke with the command input').toEqual([['layout_switch', { layoutId: 'pair' }]]);
    expect(openDialog, 'no dialog').not.toHaveBeenCalled();
  });

  it('reports the message of the command when it fails', async () => {
    const { deps } = rig(async () => ({ ok: false, error: { code: 'failed', message: 'There is no such layout.' } }));
    expect(await runProposal(proposalOf('layout_switch', { kind: 'invoke', commandId: 'layout_switch', input: { layoutId: 'x' } }), deps), 'the command\'s own message').toBe('There is no such layout.');
  });

  it('reports a fixed message when the call itself fails', async () => {
    const { deps } = rig(async () => {
      throw new Error('ipc closed');
    });
    expect(await runProposal(proposalOf('layout_switch', { kind: 'invoke', commandId: 'layout_switch', input: {} }), deps), 'no error text of the transport').toBe('The command could not be run.');
  });

  it.each([
    ['new-task', { kind: 'new-task', parentFolderId: 'f1', source: 'acme/widgets#3' }],
    ['new-task without a source', { kind: 'new-task', parentFolderId: null }],
    ['new-session', { kind: 'new-session', folderId: 'f1' }],
    ['new-swarm', { kind: 'new-swarm', parentFolderId: null }],
  ] as const)('opens the %s dialog with its request and calls no command', async (_name, dialog) => {
    const { invoke, openDialog, deps } = rig();
    const failure = await runProposal(proposalOf('task_start', { kind: 'dialog', dialog }), deps);
    expect(failure, 'opened').toBeUndefined();
    expect(openDialog.mock.calls, 'the dialog request').toEqual([[dialog]]);
    expect(invoke, 'a dialog action invokes nothing, task_start least of all').not.toHaveBeenCalled();
  });

  it('refuses an invoke action that names task_start, which starts only from its dialog', async () => {
    const { invoke, openDialog, deps } = rig();
    const failure = await runProposal(proposalOf('task_start', { kind: 'invoke', commandId: 'task_start', input: { source: 'acme/widgets#3' } }), deps);
    expect(failure, 'the bar says why').toBe('A task starts only from the New task dialog.');
    expect(invoke, 'nothing invoked').not.toHaveBeenCalled();
    expect(openDialog, 'no dialog either').not.toHaveBeenCalled();
  });
});

describe('assistant sends', () => {
  const ask: QuickbarProposal = { ...proposalOf('assistant_ask', { kind: 'invoke', commandId: 'assistant_ask', input: { text: 'hello' } }), rule: 'assistant' };
  it.each([{ origin: 'model' as const }, { rule: 'command-id' as const }, { rule: undefined }])('refuses another source %j', patch => {
    const { invoke, deps } = rig();
    const { rule: _rule, ...withoutRule } = ask;
    const proposal = patch.rule === undefined && 'rule' in patch ? withoutRule : { ...ask, ...patch } as QuickbarProposal;
    return runProposal(proposal, deps).then(failure => {
      expect(failure, 'source refused').toBe('The bar types to the assistant only what you wrote after a >.');
      expect(invoke, 'nothing typed').not.toHaveBeenCalled();
    });
  });
  it.each([
    [{ sent: true }, undefined], [{ sent: false, reason: 'Busy' }, 'Busy'],
    [{ sent: false }, "The app did not say whether it sent the text. Look at the assistant's terminal."],
    [{}, "The app did not say whether it sent the text. Look at the assistant's terminal."],
    [null, "The app did not say whether it sent the text. Look at the assistant's terminal."],
    [{ sent: false, reason: '' }, "The app did not say whether it sent the text. Look at the assistant's terminal."],
  ])('checks whether the app sent the text: %j', async (value, expected) => {
    const { invoke, deps } = rig(async () => ({ ok: true, value }));
    expect(await runProposal(ask, deps), 'send outcome').toBe(expected);
    expect(invoke.mock.calls, 'exact assistant input').toEqual([['assistant_ask', { text: 'hello' }]]);
  });
});

it.each([
  [false, undefined, {}, 'This profile uses the sign-ins of your environment, so it has no setup steps.'],
  [true, undefined, {}, 'Every setup step of this profile is done.'],
  [true, undefined, { step: 'copy' }, 'This profile has no such setup step.'],
  [true, 'leaf', { step: 'login' }, undefined],
] as const)('reports setup outcome needed=%s focused=%s', async (needed, focusedNodeId, input, expected) => {
  const { deps } = rig(async () => ({ ok: true, value: { status: { needed, steps: [] }, focusedNodeId } }));
  expect(await runProposal(proposalOf('setup_open', { kind: 'invoke', commandId: 'setup_open', input }), deps), 'setup outcome has visible feedback or a focused leaf').toBe(expected);
});

it('reveals the setup session returned by the command', async () => {
  const { onShowSurface } = await import('../layout/showSurface');
  const shown = vi.fn(); const stop = onShowSurface(shown);
  const { deps } = rig(async () => ({ ok: true, value: { status: { needed: true, steps: [] }, focusedNodeId: 'setup' } }));
  await runProposal(proposalOf('setup_open', { kind: 'invoke', commandId: 'setup_open', input: { step: 'github' } }), deps);
  expect(shown, 'the surface comes forward').toHaveBeenCalledOnce(); stop();
});

it('reveals the leaf of a setup step that is done', async () => {
  const { onShowSurface } = await import('../layout/showSurface');
  const shown = vi.fn(); const stop = onShowSurface(shown);
  const { invoke, deps } = rig(async () => ({ ok: true, value: { status: { needed: true, steps: [{ id: 'github', leafId: 'done' }] } } }));
  await runProposal(proposalOf('setup_open', { kind: 'invoke', commandId: 'setup_open', input: { step: 'github' } }), deps);
  expect(invoke.mock.calls.at(-1), 'the leaf of the step is focused').toEqual(['ui_focus_node', { nodeId: 'done' }]);
  expect(shown, 'the surface comes forward').toHaveBeenCalledOnce(); stop();
});
