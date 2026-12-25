import { CommandError } from '../commands/types';
import { refusedSessionDirectory } from '../isolation/appState';
import type { ProviderCapabilities } from '../isolation/types';

const REASONS = {
  inside: 'a session cannot run inside the data directory of the app',
  holds: 'a sandboxed session cannot run in a directory that holds the data of the app, because its agent could change that data; choose a directory that does not hold it, such as the folder of one project',
} as const;

/** Why no session may run in a directory: it lies `inside` the app data, or it `holds` that data. */
export interface SessionDirectoryRefusal {
  readonly kind: keyof typeof REASONS;
  readonly reason: string;
}

/** The error of a command that names such a directory. */
export class SessionDirectoryError extends CommandError {
  constructor(readonly refusal: SessionDirectoryRefusal) {
    super('invalid_input', refusal.reason);
  }
}

/** The refusal of a session in `cwd` under a provider; undefined when one may run there. The provider is asked for only when the directory holds the app data. */
export function sessionDirectoryRefusal(cwd: string, appRoot: string, capabilities: () => ProviderCapabilities): SessionDirectoryRefusal | undefined {
  const kind = refusedSessionDirectory(cwd, appRoot, () => capabilities().filesystem === 'enforced');
  return kind && { kind, reason: REASONS[kind] };
}
