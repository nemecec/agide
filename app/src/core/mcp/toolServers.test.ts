import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../commands/CommandRegistry';
import { CommandError, type Caller, type ToolSet } from '../commands/types';
import { callTool, toolsFrom } from './tools';

const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };

function registry(): CommandRegistry {
  const commands = new CommandRegistry();
  const base = { input: z.object({}), ui: false as const, mcp: true, run: () => ({ ran: true }) };
  commands.register({ ...base, id: 'ui_list_tree', title: 'List', description: 'App tool.' });
  commands.register({ ...base, id: 'browser_navigate', title: 'Navigate', description: 'Browser tool.', mcpServer: 'agide-browser', run: () => ({ ran: 'navigate' }) });
  return commands;
}

describe('tools per MCP server', () => {
  it('list app commands on app and browser commands without their prefix on agide-browser', () => {
    expect(toolsFrom(registry()).map((tool) => tool.name), 'app server').toEqual(['ui_list_tree']);
    expect(toolsFrom(registry(), 'agide-browser').map((tool) => tool.name), 'browser server').toEqual(['navigate']);
  });

  it('run a browser tool by its short name on agide-browser and refuse it on app under either name', async () => {
    const commands = registry();
    expect((await callTool(commands, 'navigate', {}, agent, 'agide-browser')).isError, 'browser server runs navigate').toBeUndefined();
    expect((await callTool(commands, 'navigate', {}, agent)).isError, 'short name on app').toBe(true);
    expect((await callTool(commands, 'browser_navigate', {}, agent)).isError, 'command id on app').toBe(true);
    expect((await callTool(commands, 'ui_list_tree', {}, agent, 'agide-browser')).isError, 'app tool on the browser server').toBe(true);
  });
});

describe('what an MCP caller sees', () => {
  it('lists and runs the tools of its own set', async () => {
    const commands = registry();
    const run = vi.fn(() => 'review');
    commands.register({ id: 'review_read', title: 'Review', description: 'Reads a review.', input: z.object({}), ui: false, mcp: true, toolSets: ['reviewer'], run });
    const lists = (set?: ToolSet) => toolsFrom(commands, 'app', set).some((tool) => tool.name === 'review_read');
    expect([lists(), lists('reviewer')], 'listed for the default set and for its own').toEqual([false, true]);
    expect(await callTool(commands, 'review_read', {}, agent), 'a caller of the default set').toMatchObject({ isError: true });
    expect(run, 'the command did not run').not.toHaveBeenCalled();
    expect(await callTool(commands, 'review_read', {}, { ...agent, toolSet: 'reviewer' }, 'app', 'reviewer'), 'a caller of the set').toEqual({ content: [{ type: 'text', text: 'review' }] });
  });

  it('gets the code and the message of a failure without its details', async () => {
    const commands = registry();
    const run = () => {
      throw new CommandError('refused', 'Unavailable.', { privateNote: 'other folder contents' });
    };
    commands.register({ id: 'test_private', title: 'Private', description: 'Reports a failure.', input: z.object({}), ui: false, mcp: true, run });
    expect(await callTool(commands, 'test_private', {}, agent), 'the whole answer').toEqual({ isError: true, content: [{ type: 'text', text: 'refused: Unavailable.' }] });
  });
});
