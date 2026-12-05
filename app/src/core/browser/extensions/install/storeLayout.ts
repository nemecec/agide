import { join } from 'node:path';
import { isDottedVersion } from '../manifestRules';
import { extensionIdSchema, sha256HexSchema } from '../schemas';
import type { ExtensionVersion } from '../types';

/** Where the extension store lives, and how a row names its folder. The installer writes by this layout and the host loads by it. */

/** The folder of the store below the profile data directory. */
export const STORE_DIRECTORY = 'browser-extensions';

export type FolderKey = Pick<ExtensionVersion, 'extensionId' | 'version' | 'treeHash'>;

export const storeRoot = (dataDir: string): string => join(dataDir, STORE_DIRECTORY);

/** The value of a row's `dir`: the folder of the row relative to the profile data directory, `/`-separated. */
export const relativeDir = (row: FolderKey): string => `${STORE_DIRECTORY}/${row.extensionId}/${row.version}-${row.treeHash.slice(0, 12)}`;

/**
 * The folder of a row, or `undefined` when its id, version or tree hash could not name one. It is computed from those three fields
 * and never read from the row's `dir`, which is data from the database, so a damaged or planted row cannot point outside the store.
 */
export function versionFolder(dataDir: string, row: FolderKey): string | undefined {
  if (!extensionIdSchema.safeParse(row.extensionId).success || !isDottedVersion(row.version) || !sha256HexSchema.safeParse(row.treeHash).success) return undefined;
  return join(storeRoot(dataDir), row.extensionId, `${row.version}-${row.treeHash.slice(0, 12)}`);
}
