import { expect, it } from 'vitest';
import { PROPOSAL_COMMANDS, registerProposalCommands } from './commands';
import { CommandRegistry } from '../commands/CommandRegistry';
import { notBuiltHandlers } from '../commands/commandTable';
import { inputJsonSchema } from '../commands/jsonSchema';
import { inToolSet } from '../commands/types';
it('registers tool sets, exemptions and object input schemas', () => {
  const registry = new CommandRegistry();
  const off = registerProposalCommands(registry, notBuiltHandlers(PROPOSAL_COMMANDS));
  try {
    for (const command of registry.list()) {
      const userOnly = ['proposal_decide', 'proposal_list'].includes(command.id);
      expect(command.mcp, command.id + ' MCP access').toBe(!userOnly);
      expect(command.ui, command.id + ' UI access').toEqual(userOnly ? {} : false);
      if (userOnly) expect(command.mcpExempt, command.id + ' exemption').toBe('Only the user decides a proposal.');
      else {
        expect(inToolSet(command, 'assistant'), command.id + ' assistant tool').toBe(true);
        for (const set of ['default', 'worker', 'reviewer'] as const) expect(inToolSet(command, set), command.id + ' other tool sets').toBe(false);
      }
      expect(inputJsonSchema(command), command.id + ' object schema').toMatchObject({ type: 'object' });
    }
  } finally { off(); }
});

import { proposalDecideInput } from './schemas';
it('requires the revision only for approve and ids only for keep', () => {
  const revision = 'a'.repeat(64);
  for (const value of [{ decision: 'approve_always', revision }, { decision: 'approve', revision }, { decision: 'reject' }, { decision: 'keep', nodeIds: ['one'] }]) expect(proposalDecideInput.safeParse({ proposalId: 'id', ...value }).success, 'complete decision').toBe(true);
  for (const value of [{ decision: 'approve_always' }, { decision: 'approve' }, { decision: 'reject', revision }, { decision: 'keep' }, { decision: 'approve', revision, nodeIds: ['one'] }, { decision: 'reject', nodeIds: ['one'] }]) expect(proposalDecideInput.safeParse({ proposalId: 'id', ...value }).success, 'incomplete or extraneous decision').toBe(false);
});

import { createProposalHandlers } from './commands';
import { vi } from 'vitest';
import type { ProposalStore } from './ProposalStore';
import type { AssistantHandle } from '../assistant/types';
import type { AssistantRegistry } from '../assistant/registry';
it('refuses denied launches before planning but permits a folder proposal', async () => {
  const create = vi.fn(async () => ({ proposalId: 'made' }));
  const store = { create, suggestion: () => ({ runId: 'run', readFrom: 'tab', newFolderTitle: 'Quoted', placement: null, taskTitle: null, launch: 'task', sourceRef: 'ABC-1' }) } as unknown as ProposalStore;
  const registry = { current: 'assistant', folderId: 'folder' } as AssistantRegistry;
  const handle = { launchDenied: () => true, takesFolder: () => true } as unknown as AssistantHandle;
  const commands = new CommandRegistry(); registerProposalCommands(commands, createProposalHandlers({ store, registry, handle }));
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: 'assistant', folderId: 'folder' } as const;
  const denied = await commands.invoke('assistant_suggestion_apply', { runId: 'run', use: ['newFolderTitle', 'launch'] }, caller);
  expect(denied, 'launch class refusal').toMatchObject({ ok: false, error: { code: 'refused' } });
  expect(create, 'denied launch creates nothing').not.toHaveBeenCalled();
  const folder = await commands.invoke('assistant_suggestion_apply', { runId: 'run', use: ['newFolderTitle'] }, caller);
  expect(folder.ok, 'folder without launch accepted').toBe(true);
  expect(create, 'folder proposal created').toHaveBeenCalledTimes(1);
});
it('hides cleanup records before waiting or returning their outcomes', async () => {
  const cleanup = { proposalId: 'cleanup', kind: 'cleanup', origin: 'janitor', state: 'pending', result: { outcomes: [] } };
  const waitForEnd = vi.fn(async () => cleanup);
  const store = { list: () => [cleanup], waitForEnd } as unknown as ProposalStore;
  const commands = new CommandRegistry();
  registerProposalCommands(commands, createProposalHandlers({ store, registry: { current: 'assistant' } as AssistantRegistry, handle: {} as AssistantHandle }));
  const result = await commands.invoke('proposal_result', { proposalId: 'cleanup', waitSeconds: 30 }, { kind: 'mcp', toolSet: 'assistant', sessionId: 'assistant', folderId: 'folder' });
  expect(result, 'cleanup is unknown to the assistant').toMatchObject({ ok: false, error: { code: 'not_found' } });
  expect(waitForEnd, 'hidden cleanup does not wait').not.toHaveBeenCalled();
});
