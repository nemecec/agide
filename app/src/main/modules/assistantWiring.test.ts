import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore } from '../../core/store/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { initModules } from '../modules';
import { ASSISTANT_COMMANDS } from '../../core/assistant/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import type { NoticeDeliveryKind } from '../../core/inbox/delivery/types';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, folderOf, ui } from './notesTestKit';

/** One registry of assistant sessions reaches the modules of the real graph (0054 section 6.2): the grants, the notices and the resume follow its rows. */

let dir: string;
let dataDir: string;
let app: AppModules | undefined;
const clients: Client[] = [];

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'assistant-wiring-')));
  dataDir = join(dir, 'data');
  mkdirSync(dataDir);
});
afterEach(async () => {
  try {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

async function start(): Promise<AppModules> {
  app = await startAppModules({ dataDir });
  return app;
}

/** Connects a client under a new grant of the session, as its CLI does. */
async function connect(running: AppModules, sessionId: string, folderId: string): Promise<Client> {
  const grant = running.services.mcp.grant(sessionId, folderId);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
  clients.push(client);
  return client;
}

const toolsOf = async (client: Client): Promise<string[]> => (await client.listTools()).tools.map((tool) => tool.name);

describe('the registry of assistant sessions in the real module graph', () => {
  it('refuses an ordinary session grant into a sealed folder through the graph', async () => {
    const db = openStore(':memory:');
    const running = await initModules({ db, commands: new CommandRegistry(), events: createAppEventBus(), dataDir });
    try {
      const folderId = running.services.tree.createFolder({ titleSource: 'app', title: 'Assistant' }).id;
      db.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(folderId);
      expect(() => running.services.mcp.grant('ordinary', folderId), 'the graph refuses access to the sealed folder').toThrow(/no grant/);
      expect(() => running.services.mcp.configFor('ordinary'), 'the refused session has no grant').toThrow();
    } finally {
      await running.dispose();
      db.close();
    }
  });

  it('decides the tool set of a grant', async () => {
    const running = await start();
    const folderId = await folderOf(running, 'Assistant');
    running.services.assistant.registry.begin('helper', folderId);
    const tools = await toolsOf(await connect(running, 'helper', folderId));
    expect(tools, 'the assistant lists its reads').toContain('assistant_tree');
    expect(tools, 'the assistant lists no tool of the other sessions').not.toContain('ui_list_tree');
  });

  it('keeps the notices of other services from the assistant', async () => {
    const running = await start();
    const folderId = await folderOf(running, 'Assistant');
    running.services.assistant.registry.begin('helper', folderId);
    const reported: NoticeDeliveryKind[] = [];
    const notice = { source: 'ask', noticeLine: 'line', contextLine: 'context', onDelivered: (how: NoticeDeliveryKind) => reported.push(how) } as const;
    running.services.delivery.enqueue({ ...notice, recordId: 'ordinary', sessionId: 'other' });
    expect(reported, 'a notice of an ordinary session waits for it').toEqual([]);
    running.services.delivery.enqueue({ ...notice, recordId: 'assistant', sessionId: 'helper' });
    expect(reported, 'a notice for the assistant is reported failed').toEqual(['failed']);
  });

  it('refuses to resume a session of the assistant while it is off', async () => {
    const running = await start();
    running.services.assistant.registry.begin('helper', await folderOf(running, 'Assistant'));
    expect(await codeOf(running, 'session_resume', { sessionId: 'helper' }, ui), 'a session with a row').toBe('refused');
    expect(await codeOf(running, 'session_resume', { sessionId: 'other' }, ui), 'an unknown session without a row').toBe('not_found');
  });
});

describe('the commands of the assistant in the real module graph', () => {
  it('are registered with the app and go with it', async () => {
    const running = await start();
    const ids = Object.keys(ASSISTANT_COMMANDS);
    expect(ids.filter((id) => running.commands.get(id) === undefined), 'commands that are missing').toEqual([]);
    await app?.close();
    app = undefined;
    expect(ids.filter((id) => running.commands.get(id) !== undefined), 'commands that stay after the app closed').toEqual([]);
  });

  it('are no tools of an ordinary session', async () => {
    const running = await start();
    const client = await connect(running, 'other', await folderOf(running));
    expect((await toolsOf(client)).filter((name) => name.startsWith('assistant_')), 'listed tools').toEqual([]);
    const result = (await client.callTool({ name: 'assistant_tree', arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError, 'the call fails').toBe(true);
    expect(result.content[0]?.text, 'the reason').toContain('not_found');
  });
});
