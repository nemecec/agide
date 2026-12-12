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
