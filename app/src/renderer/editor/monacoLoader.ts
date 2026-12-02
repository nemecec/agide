/**
 * Loads Monaco with `import()` on the first open of any editor and keeps the promise (0047 section 5.2); it sets
 * `self.MonacoEnvironment.getWorker` to Vite module workers, `workerFor` of `core/editor/languages` choosing the file.
 * w-monaco builds it. The stub rejects, so a component that is built before the loader fails visibly.
 */
export function loadMonaco(): Promise<never> {
  return Promise.reject(new Error('the editor host is not built yet'));
}
