import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/index';
import { registerEditorCommands } from './commands';

const ui = { kind: 'ui' } as const;

describe('editor_settings', () => {
  it('answers the defaults when the profile sets nothing, and the values it sets otherwise', async () => {
    const registry = new CommandRegistry();
    let current: Parameters<typeof registerEditorCommands>[1] extends () => infer R ? R : never = {};
    registerEditorCommands(registry, () => current);
    expect(await registry.invoke('editor_settings', {}, ui), 'defaults').toMatchObject({
      ok: true,
      value: { editor: { fontSize: 13, lineHeight: 18, reviewSideBySide: true, reviewCollapseUnchanged: true, maxModels: 20 }, review: { dwellMs: 1_500, lineByLine: { perLineMs: 100, maxMs: 10_000 } } },
    });
    current = { editor: { fontSize: 15, reviewSideBySide: false }, review: { dwellMs: 2_000, lineByLine: { perLineMs: 250 } } };
    expect(await registry.invoke('editor_settings', {}, ui), 'the profile sets some').toMatchObject({
      ok: true,
      value: { editor: { fontSize: 15, reviewSideBySide: false, lineHeight: 18 }, review: { dwellMs: 2_000, lineByLine: { perLineMs: 250, maxMs: 10_000 } } },
    });
  });

  it('is no tool and is refused for an agent', async () => {
    const registry = new CommandRegistry();
    registerEditorCommands(registry, () => ({}));
    expect(registry.list({ mcp: true }).map((command) => command.id), 'no tool').not.toContain('editor_settings');
    expect(await registry.invoke('editor_settings', {}, { kind: 'mcp', sessionId: 's', folderId: 'f' }), 'a session').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await registry.invoke('editor_settings', { extra: 1 }, ui), 'an input with a key').toMatchObject({ ok: false });
  });
});
