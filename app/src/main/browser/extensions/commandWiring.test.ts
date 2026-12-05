import { describe, expect, it } from 'vitest';
import { NOT_BUILT_EXTENSION_HANDLERS, type ExtensionCommandHandlers } from '../../../core/browser/extensions/commands';
import type { CommandContext } from '../../../core/commands/types';
import { REFRESHING_COMMANDS, reloadTabs, withSessionRefresh } from './commandWiring';

const ID = 'a'.repeat(32);
const ctx = { kind: 'ui' } as unknown as CommandContext;

function wired(overrides: Partial<Record<keyof ExtensionCommandHandlers, (...args: any[]) => unknown>> = {}, log: string[] = []) {
  const base = { ...NOT_BUILT_EXTENSION_HANDLERS, ...overrides } as ExtensionCommandHandlers;
  const handlers = withSessionRefresh(base, async () => void log.push('refresh'));
  return { handlers, log };
}

describe('the commands that change what the sessions load', () => {
  it('refresh the sessions after the handler succeeded and before the command answers', async () => {
    const log: string[] = [];
    const answers = Object.fromEntries(REFRESHING_COMMANDS.map((id) => [id, async () => (log.push(id), { answer: id })]));
    const { handlers } = wired(answers, log);
    for (const id of REFRESHING_COMMANDS) {
      log.length = 0;
      const value = await (handlers[id] as (input: unknown, ctx: CommandContext) => unknown)({ extensionId: ID }, ctx);
      expect(value, `${id} answers the handler's value`).toEqual({ answer: id });
      expect(log, `${id} runs, then refreshes`).toEqual([id, 'refresh']);
    }
    expect(REFRESHING_COMMANDS, 'the commands that change a version or a setting').toEqual([
      'browser_extension_import',
      'browser_extension_approve',
      'browser_extension_discard',
      'browser_extension_rollback',
      'browser_extension_set_services',
      'browser_extension_set_hosts',
      'browser_extension_remove',
    ]);
  });

  it('refresh the sessions also when the handler fails, pass the error on, and pass the other commands through', async () => {
    const { handlers, log } = wired({ browser_extensions_state: () => ({ extensions: [] }) });
    await expect(handlers.browser_extension_approve({ extensionId: ID, version: '1', treeHash: 'f'.repeat(64), acceptedPermissions: [] }, ctx), 'not built').rejects.toMatchObject({ code: 'not_built' });
    expect(log, 'a refresh after a failure, for what the handler changed before it failed').toEqual(['refresh']);
    expect(handlers.browser_extensions_state({}, ctx), 'passed through').toEqual({ extensions: [] });
    expect(handlers.browser_extensions_scan, 'the same function').toBe(NOT_BUILT_EXTENSION_HANDLERS.browser_extensions_scan);
  });

  it('answer the command even when the refresh fails', async () => {
    const handlers = withSessionRefresh({ ...NOT_BUILT_EXTENSION_HANDLERS, browser_extension_set_hosts: async () => ({ allowHosts: [] }) }, async () => {
      throw new Error('a session is gone');
    });
    await expect(handlers.browser_extension_set_hosts({ extensionId: ID, allowHosts: [] }, ctx), 'the setting is stored').resolves.toEqual({ allowHosts: [] });
  });
});

describe('the reload of a service\'s tabs', () => {
  it('reloads each live tab of the service and counts them', () => {
    const reloaded: number[] = [];
    const tab = (id: number, destroyed = false) => ({ id, isDestroyed: () => destroyed, reload: () => void reloaded.push(id) });
    const tabs = { web: [tab(1), tab(2, true), { id: 3, isDestroyed: () => false }, tab(4)] };
    expect(reloadTabs((service) => tabs[service as 'web'] ?? [], 'web'), 'the count').toBe(2);
    expect(reloaded, 'live tabs only').toEqual([1, 4]);
    expect(reloadTabs(() => [], 'jira'), 'a service without tabs').toBe(0);
  });
});
