import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../commands/CommandRegistry';
import { notBuiltHandlers } from '../commands/commandTable';
import type { ToolSet } from '../commands/types';
import { toolsFrom } from '../mcp/tools';
import { ASSISTANT_COMMANDS, registerAssistantCommands } from './commands';

let registry: CommandRegistry;
let unregister: () => void;
beforeEach(() => {
  registry = new CommandRegistry();
  registry.register({ id: 'test_default', title: 'Default', description: 'A command that names no tool set.', input: z.strictObject({}), ui: false, mcp: true, run: () => null });
  unregister = registerAssistantCommands(registry, notBuiltHandlers(ASSISTANT_COMMANDS));
});

const listed = (set: ToolSet): string[] => toolsFrom(registry, 'app', set).map((tool) => tool.name).sort();

describe('the commands of the assistant', () => {
  it('gives the assistant exactly its reads', () => {
    expect(listed('assistant'), 'the tools of the set assistant').toEqual(['assistant_context', 'assistant_inbox', 'assistant_preferences', 'assistant_tree']);
  });

  it('shows no command of the assistant to another tool set', () => {
    for (const set of ['default', 'worker', 'reviewer'] as const) {
      expect(listed(set).filter((name) => name.startsWith('assistant_')), `the assistant's commands in the set ${set}`).toEqual([]);
    }
    expect(listed('default'), 'the command that names no set').toEqual(['test_default']);
  });

  it('keeps the switch, the settings and the confirmations from every agent and says why', async () => {
    const bound = registry.list().filter((command) => command.ui !== false);
    expect(bound.map((command) => command.id).sort(), 'the commands of the user').toEqual([
      'assistant_disable',
      'assistant_enable',
      'assistant_preferences_confirm',
      'assistant_restart_fresh',
      'assistant_settings_get',
      'assistant_settings_set',
      'assistant_state',
    ]);
    for (const { id, mcp, mcpExempt } of bound) {
      expect(mcp, `${id} is no tool`).toBe(false);
      expect(mcpExempt, `${id} states its exemption`).toMatch(/\S/);
      const call = await registry.invoke(id, {}, { kind: 'mcp', sessionId: 's1', folderId: 'f1', toolSet: 'assistant' });
      expect(call, `${id} called by an agent`).toMatchObject({ error: { code: 'not_found' } });
    }
  });

  it('removes every command again', () => {
    unregister();
    expect(registry.list().map((command) => command.id), 'the commands that are left').toEqual(['test_default']);
  });
});
