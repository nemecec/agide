import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionIdOfKey } from '../../../src/core/browser/extensions/manifestRules';

/** The folder of the test extension. Its manifest has no `key`: a copy gets one that is generated for it. */
export function fixtureExtensionDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'agide-test-extension');
}

export interface BuiltFixtureExtension {
  /** The copy: the fixture's files and a manifest with the generated key. */
  readonly dir: string;
  /** The manifest's `key`: the base64 of the DER public key. */
  readonly key: string;
  /** The id that Chromium derives from the key. */
  readonly id: string;
  readonly version: string;
  /** The private key of the pair, for a test that signs a package or a `verified_contents.json`. */
  readonly privateKey: KeyObject;
}

/**
 * Copies the fixture extension into `destDir` and writes a key generated now into the copy's manifest, so each copy has its
 * own id and no key is stored in the repository.
 */
export function buildFixtureExtension(destDir: string): BuiltFixtureExtension {
  mkdirSync(destDir, { recursive: true });
  cpSync(fixtureExtensionDir(), destDir, { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const manifestPath = join(destDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, key }, null, 2)}\n`);
  const id = extensionIdOfKey(key);
  if (id === undefined) throw new Error('the generated key has no id');
  return { dir: destDir, key, id, version: String(manifest['version']), privateKey };
}
