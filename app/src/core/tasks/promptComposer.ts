import { randomBytes } from 'node:crypto';
export * from './promptText';

export function newNonce(): string {
  return randomBytes(8).toString('hex');
}
