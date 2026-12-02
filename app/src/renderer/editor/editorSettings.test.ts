import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EDITOR_SETTINGS } from '../../core/editor/settings';
import { loadEditorSettings, resetEditorSettings } from './editorSettings';

function install(invoke: (id: string, input?: unknown) => Promise<unknown>): void {
  (globalThis as { window?: unknown }).window = { __agideApi: { invoke } };
}

afterEach(() => {
  resetEditorSettings();
  delete (globalThis as { window?: unknown }).window;
});

describe('loadEditorSettings', () => {
  it('reads the resolved editor settings through the UI command and keeps them for the page', async () => {
    const invoke = vi.fn(async () => ({ ok: true, value: { editor: { ...DEFAULT_EDITOR_SETTINGS, fontSize: 15 }, review: {} } }));
    install(invoke);
    expect((await loadEditorSettings()).fontSize, 'the profile font size').toBe(15);
    await loadEditorSettings();
    expect(invoke, 'asked once').toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0], 'the UI-only command').toEqual(['editor_settings', {}]);
  });

  it('falls back to the defaults when the command fails', async () => {
    install(async () => ({ ok: false, error: { code: 'failed', message: 'no' } }));
    expect(await loadEditorSettings(), 'a refused command').toEqual(DEFAULT_EDITOR_SETTINGS);
  });

  it('falls back to the defaults when the call throws or no api is installed', async () => {
    install(async () => {
      throw new Error('ipc closed');
    });
    expect(await loadEditorSettings(), 'a throwing call').toEqual(DEFAULT_EDITOR_SETTINGS);
    resetEditorSettings();
    delete (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {};
    expect(await loadEditorSettings(), 'no api at all').toEqual(DEFAULT_EDITOR_SETTINGS);
  });
});
