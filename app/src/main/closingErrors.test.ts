import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { logErrorsOfClosing } from './closingErrors';

/** A `before-quit` event, which the question about unsaved text holds in a listener that comes after the one under test. */
const quit = (app: EventEmitter, held = false): void => {
  const event = { defaultPrevented: false };
  if (held) app.once('before-quit', () => { event.defaultPrevented = true; });
  app.emit('before-quit', event);
};

it('leaves an uncaught error to the box of Electron until a quit starts, and logs it from then on', async () => {
  const app = new EventEmitter();
  const main = new EventEmitter();
  const boxes: unknown[] = [];
  // Electron's own listener: it shows the box only while it is the only one.
  main.on('uncaughtException', (error: unknown) => void (main.listenerCount('uncaughtException') > 1 || boxes.push(error)));
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  logErrorsOfClosing(app, { add: (log) => main.on('uncaughtException', log), remove: (log) => main.off('uncaughtException', log) });
  main.emit('uncaughtException', 'while open');
  expect(boxes, 'the box of an app that runs').toEqual(['while open']);
  quit(app, true);
  await Promise.resolve();
  main.emit('uncaughtException', 'after the user stayed');
  expect(boxes, 'the box of an app that runs on after "Keep editing"').toEqual(['while open', 'after the user stayed']);
  quit(app);
  quit(app);
  await Promise.resolve();
  main.emit('uncaughtException', 'while closing');
  expect(boxes, 'no box while the app closes').toEqual(['while open', 'after the user stayed']);
  expect(log.mock.calls, 'logged once, also after a second request to quit').toEqual([['error while the app closes:', 'while closing']]);
  log.mockRestore();
});
