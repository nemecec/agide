import { generateKeyPairSync } from 'node:crypto';
import { extensionIdOfKey } from './manifestRules';
import type { ExtensionId } from './types';

/** A developer key for tests: base64 of the DER form of the public key, and the extension id it derives. */
export interface DeveloperKey {
  readonly base64: string;
  readonly id: ExtensionId;
}

let shared: DeveloperKey | undefined;

/** The key of the process, generated when first needed, so tests do not pay for a key each. */
export function sharedDeveloperKey(): DeveloperKey {
  if (shared === undefined) shared = newDeveloperKey();
  return shared;
}

/** A key that no other call returns. */
export function newDeveloperKey(): DeveloperKey {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const base64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { base64, id: extensionIdOfKey(base64)! };
}
