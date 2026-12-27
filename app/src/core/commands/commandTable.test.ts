import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callTool, toolsFrom } from '../mcp/tools';
import { CommandRegistry } from './CommandRegistry';
import { registerTable } from './commandTable';

const spec = { title: 'Read', description: 'Reads a value.', input: z.object({}), ui: false as const, mcp: true };
const caller = { kind: 'mcp', sessionId: 'session', folderId: 'folder' } as const;

describe('command table ownership', () => {
  it('removes all tools owned by a table and leaves an independent tool callable', async () => {
    const registry = new CommandRegistry();
    registry.register({ ...spec, id: 'other_read', run: () => 'other' });
    const run = vi.fn(() => 'owned');
    const off = registerTable(registry, { first_read: spec, second_read: spec }, { first_read: run, second_read: run });
    off();
    expect(toolsFrom(registry).map((tool) => tool.name)).toEqual(['other_read']);
    for (const id of ['first_read', 'second_read']) {
      expect(await callTool(registry, id, {}, caller)).toMatchObject({ isError: true });
    }
    expect(run).not.toHaveBeenCalled();
    expect(await callTool(registry, 'other_read', {}, caller)).toEqual({ content: [{ type: 'text', text: 'other' }] });
  });

  it.each(['other_read', 'invalid'])('rolls back earlier tools when registration fails at %s', async (id) => {
    const registry = new CommandRegistry();
    registry.register({ ...spec, id: 'other_read', run: () => 'other' });
    const run = vi.fn(() => 'owned');
    expect(() => registerTable(registry, { first_read: spec, [id]: spec }, { first_read: run, [id]: run })).toThrow();
    expect(toolsFrom(registry).map((tool) => tool.name)).toEqual(['other_read']);
    expect(await callTool(registry, 'first_read', {}, caller)).toMatchObject({ isError: true });
    expect(run).not.toHaveBeenCalled();
    expect(await callTool(registry, 'other_read', {}, caller)).toEqual({ content: [{ type: 'text', text: 'other' }] });
  });
});
