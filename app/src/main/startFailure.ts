import type { Desktop } from './context';
import { dialog } from 'electron';

/** A start and the disposal after it can both fail: the reason of the start comes first. */
const reason = (error: unknown): string =>
  error instanceof AggregateError ? error.errors.map(reason).join('\n') : error instanceof Error ? error.message : String(error);

export function startFailure(error: unknown, file: string, visible: boolean): void {
  const message = `${file}\n${reason(error)}`;
  console.error(file, error);
  if (visible) dialog.showErrorBox('Could not start Agide', message);
}

export function profileStartFailure(error: Error, name: string, desktop: Pick<Desktop, 'notify'>): void {
  console.error(name, error);
  desktop.notify({ title: `Could not start the profile ${name}`, body: error.message });
}
