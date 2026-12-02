import type { EditorWorker } from '../../core/editor/languages';
import EditorWorkerFile from 'monaco-editor/editor/editor.worker.js?worker';
import JsonWorkerFile from 'monaco-editor/languages/features/json/json.worker.js?worker';

/**
 * The worker files of the build (0047 section 5.2). Vite writes each as a file of the bundle in the ES module format,
 * never inline and never a `blob:` URL, so `worker-src 'self'` covers them. Only `monacoLoader.ts` imports this file, through `import()`.
 */
export function createWorker(kind: EditorWorker): Worker {
  return kind === 'json' ? new JsonWorkerFile() : new EditorWorkerFile();
}
