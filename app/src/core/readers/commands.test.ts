import { expect, it } from 'vitest';
import { READER_COMMANDS, registerReaderCommands } from './commands';
import { CommandRegistry } from '../commands/CommandRegistry';
import { notBuiltHandlers } from '../commands/commandTable';
import { inputJsonSchema } from '../commands/jsonSchema';
import { inToolSet } from '../commands/types';
it('registers tool sets, exemptions and object input schemas', () => {
  const registry = new CommandRegistry();
  const off = registerReaderCommands(registry, notBuiltHandlers(READER_COMMANDS));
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

import { createReaderHandlers } from './commands';
import { AssistantRegistry } from '../assistant/registry';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { openStore } from '../store';
import { vi } from 'vitest';
it('requires the current assistant for both handlers', async () => {
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db); const assistant = new AssistantRegistry({ db, tree }); assistant.begin('current', 'own');
  const commands = new CommandRegistry(); const service = { start: vi.fn(() => ({ runId: 'run' })), result: vi.fn(async () => ({ runId: 'run', state: 'queued' as const })), suggestion: () => undefined };
  registerReaderCommands(commands, createReaderHandlers({ service, registry: assistant }));
  try {
    for (const caller of [{ kind: 'mcp', sessionId: 'other', folderId: 'own', toolSet: 'assistant' }, { kind: 'mcp', sessionId: 'current', folderId: 'own' }] as const) for (const [command, input] of [['reader_start', { question: 'locate', phrase: 'find' }], ['reader_result', { runId: 'run' }]] as const) expect(await commands.invoke(command, input, caller), 'wrong session or tool set refused').toMatchObject({ ok: false });
    expect(service.start, 'refusal starts no run').not.toHaveBeenCalled(); expect(service.result, 'refusal reads no run').not.toHaveBeenCalled();
    const caller = { kind: 'mcp', sessionId: 'current', folderId: 'own', toolSet: 'assistant' } as const;
    expect(await commands.invoke('reader_start', { question: 'locate', phrase: 'find' }, caller), 'current assistant starts').toMatchObject({ ok: true });
    expect(await commands.invoke('reader_result', { runId: 'run' }, caller), 'current assistant reads').toMatchObject({ ok: true });
  } finally { db.close(); }
});
