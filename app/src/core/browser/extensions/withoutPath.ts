import { ExtensionError } from './types';

/** The name of an error of the operating system, such as `EACCES` or `ENOENT`. */
const SYSTEM_ERROR_CODE = /^E[A-Z0-9]+$/;

/**
 * An error of the operating system reaches the caller as an `unavailable` error with a fixed text and its name: the message of the
 * system's own error holds the path. Every other error passes as it is.
 */
export function withoutPath(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code !== 'string' || !SYSTEM_ERROR_CODE.test(code)) return error;
  return new ExtensionError('unavailable', `The extension files could not be read or written (${code}).`);
}
