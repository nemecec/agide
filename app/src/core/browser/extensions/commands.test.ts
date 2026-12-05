import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../commands/index';
import { EXTENSION_COMMANDS, EXTENSION_COMMAND_INPUTS, NOT_BUILT_EXTENSION_HANDLERS, registerExtensionCommands } from './commands';

const ui = { kind: 'ui' } as const;
const ID = 'nngceckbapebfimnlniiiahkandclblb';
const HASH = 'a'.repeat(64);

/** A valid input for every command of the table. */
const SAMPLE: Record<string, unknown> = {
  browser_extensions_state: {},
  browser_extensions_scan: {},
  browser_extension_import: { extensionId: ID, profileFolder: 'Default', version: '1.0' },
  browser_extension_web_store_check: { extensionId: ID },
  browser_extension_download: { extensionId: ID, version: '1.0' },
  browser_extension_download_cancel: { extensionId: ID },
  browser_extension_approve: { extensionId: ID, version: '1.0', treeHash: HASH, acceptedPermissions: [] },
  browser_extension_discard: { extensionId: ID, version: '1.0', treeHash: HASH },
  browser_extension_rollback: { extensionId: ID },
  browser_extension_set_services: { extensionId: ID, services: ['web'] },
  browser_extension_set_hosts: { extensionId: ID, allowHosts: ['bitwarden.com'] },
  browser_extension_remove: { extensionId: ID, clearData: false },
  browser_extension_reload_tabs: { service: 'web' },
};

describe('the extension commands', () => {
  it('are the extension commands, each with a sample input that its schema accepts', () => {
    expect(Object.keys(EXTENSION_COMMANDS).sort(), 'the ids').toEqual(Object.keys(SAMPLE).sort());
    for (const [id, input] of Object.entries(SAMPLE)) expect(EXTENSION_COMMAND_INPUTS[id as keyof typeof EXTENSION_COMMAND_INPUTS].safeParse(input).success, `${id} takes its sample`).toBe(true);
  });

  it('are the user\'s only: bound to the UI, no tool, and each with the reason an agent has none', () => {
    for (const [id, spec] of Object.entries(EXTENSION_COMMANDS)) {
      expect(spec.mcp, `${id} is no tool`).toBe(false);
      expect(spec.ui, `${id} is bound to the UI`).toEqual({});
      expect(spec.mcpExempt, `${id} says why`).toBe('an agent must not install, enable or configure code that reads every page of a service');
    }
  });

  it('answer not_built until a builder fills the handlers', async () => {
    const registry = new CommandRegistry();
    registerExtensionCommands(registry);
    for (const [id, input] of Object.entries(SAMPLE)) {
      expect(await registry.invoke(id, input, ui), `${id} is not built yet`).toMatchObject({ ok: false, error: { code: 'not_built' } });
    }
  });

  it('refuse an input that its schema rejects before a handler runs', async () => {
    const registry = new CommandRegistry();
    registerExtensionCommands(registry);
    expect(await registry.invoke('browser_extension_import', { extensionId: 'short', profileFolder: 'Default', version: '1.0' }, ui), 'a bad id').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await registry.invoke('browser_extensions_state', { extra: 1 }, ui), 'an input with a key').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('are listed to no agent and refused for a session', async () => {
    const registry = new CommandRegistry();
    registerExtensionCommands(registry);
    const ids = new Set(Object.keys(SAMPLE));
    expect(registry.list({ mcp: true }).filter((command) => ids.has(command.id)), 'no tool').toEqual([]);
    for (const [id, input] of Object.entries(SAMPLE)) {
      expect(await registry.invoke(id, input, { kind: 'mcp', sessionId: 's', folderId: 'f' }), `${id} for a session`).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
  });

  it('call the handlers it is given and unregister them', async () => {
    const registry = new CommandRegistry();
    const off = registerExtensionCommands(registry, { ...NOT_BUILT_EXTENSION_HANDLERS, browser_extensions_state: () => ({ extensions: [] }) });
    expect(await registry.invoke('browser_extensions_state', {}, ui), 'a filled handler').toEqual({ ok: true, value: { extensions: [] } });
    off();
    expect(await registry.invoke('browser_extensions_state', {}, ui), 'after unregistering').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});
