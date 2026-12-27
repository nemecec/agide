import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { relativeDir } from '../../../core/browser/extensions/install/storeLayout';
import { cutAtCharacter } from '../../../core/inbox/text';
import { extensionIdOfKey, refusalsOf, summarize } from '../../../core/browser/extensions/manifestRules';
import { REFUSAL_TEXT_LIMIT } from '../../../core/browser/extensions/schemas';
import { fileTreeHash, folderTreeHash, isLeftOutOfCopy } from '../../../core/browser/extensions/treeHash';
import { ExtensionError, type CatalogEntry, type ExtensionId, type ExtensionStore, type ExtensionVersion } from '../../../core/browser/extensions/types';
import type { RunCatalog } from './extensionState';

/**
 * `__agideExtensions.importDirectory(path)` of hidden runs: a test imports an unpacked extension that is not in the catalog. The
 * folder's key names the id, which joins the run's catalog without hosts; the copy goes under the store's layout and is recorded
 * `pending` (or `refused` by the manifest rules) with source `directory` and no verification, for the approval of the commands.
 */

export interface DirectoryImportDeps {
  readonly dataDir: string;
  readonly store: ExtensionStore;
  readonly catalog: RunCatalog;
  readonly now: () => Date;
}

/** The run catalog's entry of an imported directory: no default hosts and no page hosts. */
const directoryEntry = (id: ExtensionId, name: string): CatalogEntry => ({ id, name, defaultAllowHosts: [], pageHosts: [] });

/** Puts the extensions of earlier directory imports into the run catalog, so a restarted hidden run loads them again. */
export function addDirectoryImports(catalog: RunCatalog, rows: readonly ExtensionVersion[]): void {
  for (const row of rows) if (row.source.kind === 'directory') catalog.add(directoryEntry(row.extensionId, row.name));
}

const invalid = (message: string): ExtensionError => new ExtensionError('invalid_input', message);

/** Every regular file of the folder that a copy keeps, by relative path; a link or another kind of entry refuses the folder. */
async function readFolder(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(directory, entry.name), relative);
      else if (!entry.isFile()) throw new ExtensionError('refused', `${JSON.stringify(relative)} is not a regular file.`, 'not_regular');
      else if (!isLeftOutOfCopy(relative)) files.set(relative, await readFile(join(directory, entry.name)));
    }
  };
  await walk(root, '');
  return files;
}

function parse(text: Buffer | undefined, what: string): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text.toString('utf8')) as unknown;
  } catch {
    throw invalid(`${what} is not JSON.`);
  }
}

export async function importDirectory(source: string, deps: DirectoryImportDeps): Promise<ExtensionVersion> {
  const files = await readFolder(source);
  const manifestBytes = files.get('manifest.json');
  if (manifestBytes === undefined) throw invalid('The folder has no manifest.json.');
  const manifest = parse(manifestBytes, 'manifest.json');
  const locale = (manifest as { default_locale?: unknown } | null)?.default_locale;
  const messages = typeof locale === 'string' ? parse(files.get(`_locales/${locale}/messages.json`), 'The message catalog') : undefined;
  const summary = summarize(manifest, { messages, fallbackName: 'Test extension' });
  const extensionId = summary.key === undefined ? undefined : extensionIdOfKey(summary.key);
  if (extensionId === undefined) throw invalid('The manifest has no key that names an extension id.');
  deps.catalog.add(directoryEntry(extensionId, summary.name));
  const entry = deps.catalog.get(extensionId)!;

  const treeHash = folderTreeHash([...files].map(([path, data]) => ({ path, root: fileTreeHash(data) })));
  const recorded = deps.store.find(extensionId, summary.version, treeHash);
  if (recorded !== undefined) return recorded;
  const dir = relativeDir({ extensionId, version: summary.version, treeHash });
  let bytes = 0;
  for (const [path, data] of files) {
    const target = join(deps.dataDir, dir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    bytes += data.length;
  }
  const refusal = refusalsOf(summary, entry)
    .map((item) => item.message)
    .join(' ');
  return deps.store.insert({
    extensionId,
    version: summary.version,
    name: summary.name,
    dir,
    source: { kind: 'directory' },
    treeHash,
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    permissions: summary,
    verification: 'none',
    bytes,
    importedAt: deps.now().toISOString(),
    ...(refusal === '' ? { state: 'pending' as const } : { state: 'refused' as const, refusal: refusal.length <= REFUSAL_TEXT_LIMIT ? refusal : `${cutAtCharacter(refusal, REFUSAL_TEXT_LIMIT - 1)}…` }),
  });
}
