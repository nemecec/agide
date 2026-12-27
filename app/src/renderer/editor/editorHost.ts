import { useEffect, useState } from 'react';
import type { EditorSettings } from '../../core/editor/settings';
import { loadEditorSettings } from './editorSettings';
import { loadMonaco, type Monaco } from './monacoLoader';
import { createModelRegistry, type ModelRegistry } from './models';
import { createTextModel } from './modelText';
import type { editor } from 'monaco-editor/editor/editor.api.js';

/** What a mounted editor needs besides its own props: Monaco, the settings and the model registry, all shared by the page. */
export interface EditorHost {
  readonly monaco: Monaco;
  readonly settings: EditorSettings;
  readonly models: ModelRegistry<editor.ITextModel>;
}

let hosting: Promise<EditorHost> | undefined;

/** Loads Monaco and the settings once and builds the registry over them. */
export function loadEditorHost(): Promise<EditorHost> {
  hosting ??= Promise.all([loadMonaco(), loadEditorSettings()])
    .then(([monaco, settings]) => ({
      monaco,
      settings,
      models: createModelRegistry<editor.ITextModel>(
        { create: (uri, text, language) => createTextModel(text, (body) => monaco.editor.createModel(body, language, monaco.Uri.parse(uri))), dispose: (model) => model.dispose() },
        () => settings.maxModels,
      ),
    }))
    .catch((error: unknown) => {
      hosting = undefined;
      throw error;
    });
  return hosting;
}

/** Forgets the host; tests use it. */
export function resetEditorHost(): void {
  hosting = undefined;
}

export interface EditorHostState {
  readonly host: EditorHost | undefined;
  readonly error: string | undefined;
}

/** The host once Monaco has loaded, or the message of a failed load; an editor shows nothing in between. */
export function useEditorHost(): EditorHostState {
  const [state, setState] = useState<EditorHostState>({ host: undefined, error: undefined });
  useEffect(() => {
    let live = true;
    loadEditorHost().then(
      (host) => live && setState({ host, error: undefined }),
      (error: unknown) => live && setState({ host: undefined, error: error instanceof Error ? error.message : String(error) }),
    );
    return () => {
      live = false;
    };
  }, []);
  return state;
}
