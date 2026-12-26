import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { onTestFinished, expect, it } from 'vitest';
import { z } from 'zod';
import { AssistantRegistry } from '../../core/assistant/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/index';
import { init } from './mcp';

/** The mcp module over a tree with an open folder and a sealed one that holds a nested folder. The session `helper` has a row of the assistant. */
async function start() {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const registry = new AssistantRegistry({ db, tree });
  const open = tree.createFolder({ titleSource: 'user', title: 'Open' }).id;
  const sealed = tree.createFolder({ titleSource: 'user', title: 'Assistant' }).id;
  const nested = tree.createFolder({ titleSource: 'user', title: 'Nested', parentId: sealed }).id;
  db.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(sealed);
  registry.begin('helper', sealed);
  const commands = new CommandRegistry();
  commands.register({
    id: 'probe_caller',
    title: 'Probe',
    description: 'Answers the folder and the tool set of the caller.',
    input: z.object({}),
    ui: false,
    mcp: true,
    toolSets: ['default', 'worker', 'reviewer', 'assistant'],
    run: (_input, { caller }) => (caller.kind === 'mcp' ? { folderId: caller.folderId, toolSet: caller.toolSet } : {}),
  });
  const handle = await init({ db, commands, events: createAppEventBus(), dataDir: '/nonexistent' }, { tree, registry });
  onTestFinished(async () => {
    await handle.dispose?.();
    db.close();
  });
  /** What a command of the session learns about its caller, through the listener with the session's grant. */
  const callerOf = async (sessionId: string): Promise<unknown> => {
    const { url, headers } = handle.service.configFor(sessionId).mcpServers.app;
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    try {
      const result = (await client.callTool({ name: 'probe_caller', arguments: {} })) as { content: { text: string }[] };
      return JSON.parse(result.content[0]?.text ?? 'null');
    } finally {
      await client.close();
    }
  };
  return { mcp: handle.service, callerOf, open, sealed, nested };
}

it('gives a session of the assistant its tool set at every grant, without a declaration', async () => {
  const { mcp, callerOf, sealed } = await start();
  mcp.grant('helper', sealed);
  expect(await callerOf('helper'), 'the first grant').toEqual({ folderId: sealed, toolSet: 'assistant' });
  mcp.revoke('helper');
  mcp.grant('helper', sealed);
  expect(await callerOf('helper'), 'the grant after a revoke').toEqual({ folderId: sealed, toolSet: 'assistant' });
});

it('refuses another tool set for a session of the assistant and keeps its grant', async () => {
  const { mcp, callerOf, sealed } = await start();
  const { token } = mcp.grant('helper', sealed);
  expect(() => mcp.grant('helper', sealed, { toolSet: 'worker' }), 'a grant that names another set').toThrow('helper');
  expect(() => mcp.declareToolSet('helper', 'default'), 'a declaration of another set').toThrow('helper');
  expect(mcp.configFor('helper').mcpServers.app.headers.Authorization, 'the token of the first grant').toBe(`Bearer ${token}`);
  expect(await callerOf('helper'), 'the set of the first grant').toEqual({ folderId: sealed, toolSet: 'assistant' });
});

it('gives every other session the default set', async () => {
  const { mcp, callerOf, open } = await start();
  mcp.grant('other', open);
  expect(await callerOf('other'), 'a session without a row').toEqual({ folderId: open, toolSet: 'default' });
});

it('grants no other session access inside a sealed folder', async () => {
  const { mcp, callerOf, open, sealed, nested } = await start();
  expect(() => mcp.grant('other', sealed), 'a grant in the sealed folder').toThrow('other');
  expect(() => mcp.grant('other', nested), 'a grant in a folder inside it').toThrow('other');
  expect(() => mcp.configFor('other'), 'a refused grant leaves none').toThrow();
  mcp.grant('other', open);
  expect(() => mcp.rescope('other', sealed), 'a rescope into the sealed folder').toThrow('other');
  expect(() => mcp.rescope('other', nested), 'a rescope into a folder inside it').toThrow('other');
  expect(await callerOf('other'), 'the grant keeps its folder').toEqual({ folderId: open, toolSet: 'default' });
});

it('lets a session of the assistant into the sealed folder', async () => {
  const { mcp, callerOf, open, sealed, nested } = await start();
  mcp.grant('helper', open);
  mcp.rescope('helper', sealed);
  expect(await callerOf('helper'), 'a rescope into the sealed folder').toEqual({ folderId: sealed, toolSet: 'assistant' });
  mcp.grant('helper', nested);
  expect(await callerOf('helper'), 'a grant in a folder inside it').toEqual({ folderId: nested, toolSet: 'assistant' });
});
