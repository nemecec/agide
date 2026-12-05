import { refusalsOf, summarize } from '../manifestRules';
import { manifestProblem } from '../schemas';
import { fileTreeHash, isSourceMap, skipsHashCheck } from '../treeHash';
import type { CatalogEntry, PermissionSummary, Verification } from '../types';
import { parseVerifiedContents } from './verifiedContents';

export interface CheckOutcome {
  readonly summary: PermissionSummary;
  /** Why the copy is refused; a refused copy is recorded with this text and no folder. */
  readonly refusal?: string;
  readonly verification: Verification;
}

export interface CheckRequest {
  readonly entry: CatalogEntry;
  /** The copied files by relative path. */
  readonly files: ReadonlyMap<string, Buffer>;
  /** The bytes of `_metadata/verified_contents.json`, or `undefined` when Chrome wrote none. */
  readonly verifiedContents: Buffer | undefined;
  /** The version the import asked for. */
  readonly answeredVersion: string;
  /** The key that signs the `webstore` entry of the record: base64 of the DER SubjectPublicKeyInfo. */
  readonly webStoreKey: string;
}

function parsedJson(bytes: Buffer | undefined): unknown {
  if (bytes === undefined) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The check of a copy: the manifest rules, then the browser's record of the files. A copy that breaks a rule is refused, as is a copy
 * whose record names another extension or version, whose `webstore` signature does not verify, whose files differ from the record
 * or are missing, or that holds a file the record does not list. A copy with no record is accepted with verification `none`, one
 * whose record has no `webstore` signature entry with `tree_hashes`, and a verified one with `webstore_signature`.
 */
export function checkVersion({ entry, files, verifiedContents, answeredVersion, webStoreKey }: CheckRequest): CheckOutcome {
  const manifest = parsedJson(files.get('manifest.json'));
  const problem = manifestProblem(manifest);
  if (problem !== undefined) return { summary: summarize(undefined, { fallbackName: entry.name }), refusal: problem, verification: 'none' };
  const defaultLocale = (manifest as { default_locale?: unknown }).default_locale;
  const messages = typeof defaultLocale === 'string' ? parsedJson(files.get(`_locales/${defaultLocale}/messages.json`)) : undefined;
  const summary = summarize(manifest, { messages, fallbackName: entry.name });
  const refusals = refusalsOf(summary, entry);
  if (refusals.length > 0) return { summary, refusal: refusals.map((item) => item.message).join(' '), verification: 'none' };
  if (summary.version !== answeredVersion) return { summary, refusal: 'The version in the manifest is not the version that was asked for.', verification: 'none' };
  if (verifiedContents === undefined) return { summary, verification: 'none' };
  const parsed = parseVerifiedContents(verifiedContents, webStoreKey);
  if (!parsed.ok) return { summary, refusal: parsed.problem, verification: 'none' };
  const record = parsed.contents;
  if (record.itemId !== entry.id || record.itemVersion !== summary.version) return { summary, refusal: 'The browser\'s record of the files is for another extension or another version.', verification: 'none' };
  if (record.signature === 'invalid') return { summary, refusal: 'The Web Store signature in the browser\'s record of the files does not verify.', verification: 'none' };
  const skips = skipsHashCheck(manifest);
  for (const [path, root] of record.files) {
    const data = files.get(path);
    if (skips(path, data)) continue;
    if (data === undefined) {
      if (isSourceMap(path)) continue;
      return { summary, refusal: `The file ${path} is listed in the browser's record and is missing.`, verification: 'none' };
    }
    if (!fileTreeHash(data).equals(root)) return { summary, refusal: `The file ${path} differs from the browser's record.`, verification: 'none' };
  }
  for (const path of files.keys()) {
    if (!record.files.has(path)) return { summary, refusal: `The file ${path} is not in the browser's record.`, verification: 'none' };
  }
  return { summary, verification: record.signature === 'valid' ? 'webstore_signature' : 'tree_hashes' };
}
