import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cutAtCharacter } from '../../../inbox/text';
import { compareVersions, isDottedVersion } from '../manifestRules';
import type { BrowserRoot } from '../profileBrowsers';
import type { CatalogEntry, ExtensionId, ImportCandidate } from '../types';
import { compareCandidates } from '../updateOffers';
import { HAS_CONTROL_CHARACTER, readRegularFile } from './storeFiles';

/**
 * The scan of the data folders of Chrome and Ardia: which catalog extensions the user's browser profiles hold, and in which version.
 * Both browsers keep their profiles the same way, so one scan reads both. Only the names of folders are read, plus `Local State`
 * for the profile names. Links are never followed, a data folder that is not there is skipped, and an entry that cannot be read is
 * skipped, so one odd profile does not hide the others.
 */

const PROFILE_NAME_LIMIT = 80;
const NOT_PLAIN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_LOCAL_STATE_BYTES = 16 * 1024 * 1024;
const VERSION_FOLDER = /^(.+)_(\d{1,6})$/u;
const EXTENSION_ID = /^[a-p]{32}$/;

/** The Chrome data folder of a user on macOS, under their Application Support folder. */
export const defaultChromeDataDir = (appData: string): string => join(appData, 'Google', 'Chrome');

/** The Ardia data folder of a user on macOS, under their Application Support folder. */
export const defaultArdiaDataDir = (appData: string): string => join(appData, 'com.ardia.browser', 'Chromium');

interface VersionFolder {
  readonly version: string;
  readonly install: number;
  readonly path: string;
  readonly modifiedMs: number;
}

/** A name that is one folder name and nothing that walks out of the data folder. */
const isProfileFolderName = (name: string): boolean =>
  name !== '' && name !== '.' && name !== '..' && name.length <= 255 && !/[/\\]/.test(name) && !HAS_CONTROL_CHARACTER.test(name);

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function namesIn(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

const newerFirst = (a: Omit<VersionFolder, 'modifiedMs'>, b: Omit<VersionFolder, 'modifiedMs'>): number =>
  (a.version === b.version ? 0 : compareVersions(b.version, a.version)) || b.install - a.install || (a.path < b.path ? -1 : 1);

/**
 * The version folders of one extension, newest first: the higher version, and for the same version the later install. Without
 * `wanted`, only folders named like a dotted version count; with it, the folders of that version text.
 */
async function versionFolders(extensionDir: string, wanted?: string): Promise<VersionFolder[]> {
  const parsed: Omit<VersionFolder, 'modifiedMs'>[] = [];
  for (const name of await namesIn(extensionDir)) {
    const match = VERSION_FOLDER.exec(name);
    if (match === null || (wanted === undefined ? !isDottedVersion(match[1]!) : match[1] !== wanted)) continue;
    parsed.push({ version: match[1]!, install: Number(match[2]), path: join(extensionDir, name) });
  }
  parsed.sort(newerFirst);
  const found: VersionFolder[] = [];
  for (const folder of parsed) {
    try {
      const stat = await lstat(folder.path);
      if (stat.isDirectory()) found.push({ ...folder, modifiedMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  return found;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The names the browser shows for its profiles, by folder, from `Local State`. A missing or odd file gives none. */
async function profileNames(rootDir: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const data = await readRegularFile(join(rootDir, 'Local State'), MAX_LOCAL_STATE_BYTES);
    if (data === undefined) return names;
    const root: unknown = JSON.parse(data.toString('utf8'));
    const cache = isObject(root) && isObject(root.profile) ? root.profile.info_cache : undefined;
    if (!isObject(cache)) return names;
    for (const [folder, entry] of Object.entries(cache)) {
      if (!isObject(entry) || typeof entry.name !== 'string') continue;
      const name = cutAtCharacter(entry.name.replace(NOT_PLAIN, '').trim(), PROFILE_NAME_LIMIT).trim();
      if (name !== '') names.set(folder, name);
    }
  } catch {
    return names;
  }
  return names;
}

export interface ScanOptions {
  readonly roots: readonly BrowserRoot[];
  readonly catalog: readonly CatalogEntry[];
}

/** The newest version of each catalog extension in each profile of one data folder, which must be a real directory. */
async function scanRoot({ browser, dir }: BrowserRoot, catalog: readonly CatalogEntry[]): Promise<ImportCandidate[]> {
  if (!(await isRealDirectory(dir))) return [];
  const names = await profileNames(dir);
  const candidates: ImportCandidate[] = [];
  for (const profileFolder of (await namesIn(dir)).filter(isProfileFolderName)) {
    const extensions = join(dir, profileFolder, 'Extensions');
    if (!(await isRealDirectory(join(dir, profileFolder))) || !(await isRealDirectory(extensions))) continue;
    for (const entry of catalog) {
      const extensionDir = join(extensions, entry.id);
      if (!(await isRealDirectory(extensionDir))) continue;
      const newest = (await versionFolders(extensionDir))[0];
      if (newest === undefined) continue;
      const profileName = names.get(profileFolder);
      candidates.push({
        extensionId: entry.id,
        browser,
        profileFolder,
        ...(profileName === undefined ? {} : { profileName }),
        version: newest.version,
        writtenAt: new Date(newest.modifiedMs).toISOString(),
      });
    }
  }
  return candidates;
}

/**
 * The newest version of each catalog extension in each profile of each data folder, in the order of `compareCandidates`.
 * `writtenAt` is the modification time of the version folder. A data folder that is missing or is a link gives nothing.
 */
export async function scanBrowserProfiles({ roots, catalog }: ScanOptions): Promise<ImportCandidate[]> {
  const candidates: ImportCandidate[] = [];
  for (const root of roots) candidates.push(...(await scanRoot(root, catalog)));
  return candidates.sort(compareCandidates);
}

/**
 * The folder of one version of an extension in a profile of a browser's data folder, or `undefined` when it is not there as a
 * real directory. When the browser wrote the version more than once, the later install. The profile folder name must be one
 * folder name; the version is only compared with the names of the folders that are there, so it cannot name another place.
 */
export async function findVersionFolder(rootDir: string, profileFolder: string, id: ExtensionId, version: string): Promise<string | undefined> {
  if (!isProfileFolderName(profileFolder) || !EXTENSION_ID.test(id)) return undefined;
  const profile = join(rootDir, profileFolder);
  const extensions = join(profile, 'Extensions');
  const extensionDir = join(extensions, id);
  for (const directory of [rootDir, profile, extensions, extensionDir]) if (!(await isRealDirectory(directory))) return undefined;
  return (await versionFolders(extensionDir, version))[0]?.path;
}
