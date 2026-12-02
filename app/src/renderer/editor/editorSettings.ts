import type { EditorSettingsView } from '../../core/editor/commands';
import { DEFAULT_EDITOR_SETTINGS, type EditorSettings } from '../../core/editor/settings';
import { api } from '../api';

let loading: Promise<EditorSettings> | undefined;

/**
 * The editor settings of the profile through the UI-only command `editor_settings`, read once per page. A failed read gives the
 * defaults, so an editor still opens; the font, the wrap and the model cap are conveniences, not a gate.
 */
export function loadEditorSettings(): Promise<EditorSettings> {
  loading ??= (async () => {
    try {
      const result = await api().invoke<EditorSettingsView>('editor_settings', {});
      return result.ok ? result.value.editor : DEFAULT_EDITOR_SETTINGS;
    } catch {
      return DEFAULT_EDITOR_SETTINGS;
    }
  })();
  return loading;
}

/** Forgets the read settings; tests use it. */
export function resetEditorSettings(): void {
  loading = undefined;
}
