import type { EditorWorker } from '../../core/editor/languages';
import { workerFor } from '../../core/editor/languages';
import { setupMonaco } from './monacoSetup';
import type * as MonacoApi from 'monaco-editor/editor/editor.api.js';

export type Monaco = typeof MonacoApi;

export interface LoaderDeps {
  /** The curated module of Monaco. */
  importModules(): Promise<Monaco>;
  createWorker(kind: EditorWorker): Worker | Promise<Worker>;
  /** Called once with the loaded Monaco, before the first editor exists. */
  setup(monaco: Monaco): void;
  /** The object that holds `MonacoEnvironment`. */
  readonly scope: { MonacoEnvironment?: MonacoApi.Environment | undefined };
}

export const defaultLoaderDeps: LoaderDeps = {
  importModules: () => import('./monacoModules'),
  createWorker: async (kind) => (await import('./monacoWorkers')).createWorker(kind),
  setup: setupMonaco,
  scope: globalThis as LoaderDeps['scope'],
};

let loading: Promise<Monaco> | undefined;

/**
 * Loads Monaco with `import()` on the first open of any editor and keeps the promise (0047 section 5.2), so the start of the
 * app does not evaluate it. `MonacoEnvironment.getWorker` answers every label through `workerFor`: the JSON worker for `json`
 * and the editor worker for the rest, so no other worker file can be asked for. A failed load is forgotten, so the next editor tries again.
 */
export function loadMonaco(deps: LoaderDeps = defaultLoaderDeps): Promise<Monaco> {
  if (loading !== undefined) return loading;
  deps.scope.MonacoEnvironment = { getWorker: (_id, label) => deps.createWorker(workerFor(label)) };
  const started = deps
    .importModules()
    .then((monaco) => {
      deps.setup(monaco);
      return monaco;
    })
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  loading = started;
  return started;
}

/** Forgets the loaded Monaco; tests use it to load again with other dependencies. */
export function resetMonacoLoader(): void {
  loading = undefined;
}
