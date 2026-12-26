import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { vi } from 'vitest';
import type { Caller } from '../../core/commands/index';
import type { InboxItem } from '../../core/inbox/index';
import type { AppModules } from '../appForTests';

/** Helpers of the module tests of notes and mounts (0044 section 5). The contracts step owns this file; no builder edits it. */

export const ui = { kind: 'ui' } as const satisfies Caller;

export async function folderOf(running: AppModules, title = 'A'): Promise<string> {
  const result = await running.commands.invoke('ui_create_folder', { title }, ui);
  if (!result.ok) throw new Error('no folder');
  return (result.value as { id: string }).id;
}

export async function codeOf(running: AppModules, id: string, input: unknown, caller: Caller): Promise<string> {
  const result = await running.commands.invoke(id, input, caller);
  return result.ok ? 'ok' : result.error.code;
}

/** The open approval card whose text contains `text`, once the call that asks for it has posted it. */
export const openCard = (running: AppModules, text = ''): Promise<InboxItem> =>
  vi.waitFor(
    () => {
      const card = running.services.inbox.list({ kinds: ['approval'] }).find((item) => item.state === 'new' && item.message.includes(text));
      if (card === undefined) throw new Error(`no open approval card with the text "${text}"`);
      return card;
    },
    { timeout: 15_000, interval: 5 },
  );

/** The deps of the last call of a mocked `init`. */
export const depsOf = (init: unknown): Record<string, unknown> => vi.mocked(init as (ctx: unknown, deps: Record<string, unknown>) => unknown).mock.calls.at(-1)?.[1] ?? {};

/** Connects an MCP client as the agent of a folder; the caller closes `client`. */
export async function connectAgent(running: AppModules, folderId: string): Promise<{ client: Client; tools: string[] }> {
  const grant = running.services.mcp.grant('s1', folderId);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
  return { client, tools: (await client.listTools()).tools.map((tool) => tool.name) };
}
