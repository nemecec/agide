import type { EventEmitter } from 'node:events';

/**
 * Electron answers an uncaught error of the main process with a box that waits for a click, unless the app listens itself. While
 * the box is open no timer runs, so a limit on the closing does not end the process, and a hidden run has nobody who can click.
 * From the start of a quit such an error goes to the log, until the user keeps the app open.
 */
export function logErrorsOfClosing(app: Pick<EventEmitter, 'on'>, uncaught: { add(log: (error: unknown) => void): unknown; remove(log: (error: unknown) => void): unknown }): void {
  const log = (error: unknown): void => console.error('error while the app closes:', error);
  app.on('before-quit', (event: { readonly defaultPrevented: boolean }) => {
    uncaught.remove(log);
    uncaught.add(log);
    // The listeners after this one decide whether the question about unsaved text holds the quit; its answer starts another one.
    queueMicrotask(() => { if (event.defaultPrevented) uncaught.remove(log); });
  });
}
