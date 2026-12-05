import { createHash } from 'node:crypto';
import { sharedDeveloperKey } from './developerKeyFixture';
import { isSourceMap } from './treeHash';
import { ExtensionError, type DownloadRefusal, type ExtensionId, type WebStoreDownloader, type WebStoreUpdate } from './types';
import { judgeUpdate } from './webStore';

/**
 * The flaws a package or an answer can have, as the downloader contract names them. A flaw of the `check` phase is in the
 * update answer; one of the `download` phase is in the transfer or the package. The reason is the `DownloadRefusal` a
 * downloader gives for it. A downloader over a real network builds each flaw into the bytes it serves.
 */
export const PACKAGE_FLAWS = [
  'answer_for_other_id',
  'two_apps',
  'oversized_answer',
  'malformed_updatecheck',
  'redirect_outside_list',
  'fourth_redirect',
  'body_over_limit',
  'slow_body',
  'hash_differs',
  'no_magic',
  'other_format_version',
  'oversized_header',
  'truncated_proof',
  'repeated_signed_header',
  'crx_id_not_key_hash',
  'developer_key_other_id',
  'bad_developer_signature',
  'missing_publisher_proof',
  'bad_publisher_proof',
  'publisher_key_not_parameter',
  'archive_byte_changed',
  'zip_dot_dot',
  'zip_leading_slash',
  'zip_backslash',
  'zip_link_mode',
  'zip_fifo_mode',
  'zip_case_clash',
  'zip_local_name_differs',
  'zip_encrypted',
  'zip_zip64',
  'zip_unknown_method',
  'zip_too_many_entries',
  'zip_inflates_past_size',
] as const;

export type PackageFlaw = (typeof PACKAGE_FLAWS)[number];

export const FLAW_REFUSALS: Readonly<Record<PackageFlaw, DownloadRefusal>> = {
  answer_for_other_id: 'unexpected_answer',
  two_apps: 'unexpected_answer',
  oversized_answer: 'unexpected_answer',
  malformed_updatecheck: 'unexpected_answer',
  redirect_outside_list: 'host_not_allowed',
  fourth_redirect: 'unexpected_answer',
  body_over_limit: 'too_large',
  slow_body: 'timeout',
  hash_differs: 'hash_mismatch',
  no_magic: 'not_crx3',
  other_format_version: 'not_crx3',
  oversized_header: 'bad_header',
  truncated_proof: 'bad_header',
  repeated_signed_header: 'bad_header',
  crx_id_not_key_hash: 'id_mismatch',
  developer_key_other_id: 'id_mismatch',
  bad_developer_signature: 'developer_signature',
  missing_publisher_proof: 'webstore_signature',
  bad_publisher_proof: 'webstore_signature',
  publisher_key_not_parameter: 'webstore_signature',
  archive_byte_changed: 'developer_signature',
  zip_dot_dot: 'zip_rule',
  zip_leading_slash: 'zip_rule',
  zip_backslash: 'zip_rule',
  zip_link_mode: 'zip_rule',
  zip_fifo_mode: 'zip_rule',
  zip_case_clash: 'zip_rule',
  zip_local_name_differs: 'zip_rule',
  zip_encrypted: 'zip_rule',
  zip_zip64: 'zip_rule',
  zip_unknown_method: 'zip_rule',
  zip_too_many_entries: 'zip_rule',
  zip_inflates_past_size: 'zip_rule',
};

export const FLAW_PHASE: Readonly<Record<PackageFlaw, 'check' | 'download'>> = Object.fromEntries(
  PACKAGE_FLAWS.map((flaw) => [flaw, ['answer_for_other_id', 'two_apps', 'oversized_answer', 'malformed_updatecheck'].includes(flaw) ? 'check' : 'download']),
) as Record<PackageFlaw, 'check' | 'download'>;

/** The files of a clean package, as a Web Store package has them: no `key` in the manifest, a source map and a `_metadata` folder. */
export function defaultPackageFiles(version: string): Record<string, string> {
  return {
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Fixture extension', version, permissions: ['storage'], action: { default_popup: 'popup.html' }, background: { service_worker: 'background.js' } }),
    'background.js': `// background ${version}\n`,
    'popup.html': '<!doctype html><title>popup</title>',
    'overlay/menu.html': '<!doctype html><title>menu</title>',
    'images/icon.png': 'png-bytes',
    '_locales/en/messages.json': '{"extName":{"message":"Fixture extension"}}',
    'popup.js.map': '{"version":3}',
    '_metadata/verified_contents.json': '[]',
  };
}

type Served = { readonly kind: 'package'; readonly version: string; readonly files: Readonly<Record<string, string>>; readonly flaw?: PackageFlaw } | { readonly kind: 'noupdate' };

const refuse = (reason: DownloadRefusal, message: string): ExtensionError => new ExtensionError('refused', message, reason);

/**
 * A `WebStoreDownloader` with no network and no disk. A test serves a package or `noupdate`; `check` and `download` then behave as
 * the contract describes, using the pure rules of `webStore.ts` for the update decision. The folder it extracts is kept in memory
 * and read through `entries`, `readText` and `stagedFiles`. A flaw is a refusal with its reason; nothing is written for it.
 */
export class InMemoryWebStoreDownloader implements WebStoreDownloader {
  /** The id that `key` derives; a catalog entry for tests uses it. */
  readonly extensionId: ExtensionId = sharedDeveloperKey().id;
  /** The developer's public key, base64 of its DER form. */
  readonly key: string = sharedDeveloperKey().base64;
  checks = 0;
  packages = 0;
  private served: Served = { kind: 'noupdate' };
  private readonly staged = new Map<string, string>();

  serve(spec: { readonly version: string; readonly files?: Readonly<Record<string, string>>; readonly flaw?: PackageFlaw }): void {
    this.served = { kind: 'package', version: spec.version, files: spec.files ?? defaultPackageFiles(spec.version), ...(spec.flaw === undefined ? {} : { flaw: spec.flaw }) };
  }

  serveNoUpdate(): void {
    this.served = { kind: 'noupdate' };
  }

  async check(id: ExtensionId, approved: string | null, signal: AbortSignal): Promise<WebStoreUpdate | null> {
    this.checks += 1;
    if (signal.aborted) throw refuse('cancelled', 'The check was cancelled.');
    const served = this.served;
    if (served.kind === 'noupdate') return judgeUpdate(null, approved);
    if (served.flaw !== undefined && FLAW_PHASE[served.flaw] === 'check') throw refuse(FLAW_REFUSALS[served.flaw], `The store's answer is not usable (${served.flaw}).`);
    return judgeUpdate({ version: served.version, codebase: `https://clients2.google.com/in-memory/${id}/${served.version}.crx`, sha256: this.packageHash(served) }, approved);
  }

  async download(
    _id: ExtensionId,
    update: WebStoreUpdate,
    stagingDir: string,
    onProgress: (bytes: number, total?: number) => void,
    signal: AbortSignal,
  ): Promise<{ readonly folder: string; readonly packageSha256: string }> {
    if (signal.aborted) throw refuse('cancelled', 'The download was cancelled.');
    this.packages += 1;
    const served = this.served;
    if (served.kind !== 'package') throw refuse('unexpected_answer', 'The store no longer offers this version.');
    if (served.flaw !== undefined) throw refuse(FLAW_REFUSALS[served.flaw], `The package is not usable (${served.flaw}).`);
    if (update.sha256 !== undefined && this.packageHash(served) !== update.sha256) throw refuse('hash_mismatch', 'The package is not the one the store announced.');
    const total = Object.values(served.files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    for (const share of [0.25, 0.5, 1]) {
      onProgress(Math.round(total * share), total);
      if (signal.aborted) throw refuse('cancelled', 'The download was cancelled.');
    }
    const folder = `${stagingDir}/package`;
    for (const [path, text] of Object.entries(served.files)) {
      if (isSourceMap(path) || path.startsWith('_metadata/')) continue;
      this.staged.set(`${folder}/${path}`, path === 'manifest.json' ? JSON.stringify({ ...(JSON.parse(text) as object), key: this.key }) : text);
    }
    return { folder, packageSha256: this.packageHash(served) };
  }

  /** Every file and directory below `dir`, relative and sorted; a directory ends with a slash. */
  entries(dir: string): string[] {
    const prefix = `${dir}/`;
    const found = new Set<string>();
    for (const path of this.staged.keys()) {
      if (!path.startsWith(prefix)) continue;
      const relative = path.slice(prefix.length);
      const parts = relative.split('/');
      for (let at = 1; at < parts.length; at += 1) found.add(`${parts.slice(0, at).join('/')}/`);
      found.add(relative);
    }
    return [...found].sort();
  }

  readText(path: string): string {
    const text = this.staged.get(path);
    if (text === undefined) throw new Error(`no staged file ${path}`);
    return text;
  }

  /** The files of a folder that a download extracted, by relative path; `undefined` for a folder that was not extracted. */
  stagedFiles(folder: string): Record<string, string> | undefined {
    const prefix = `${folder}/`;
    const files = [...this.staged].filter(([path]) => path.startsWith(prefix)).map(([path, text]) => [path.slice(prefix.length), text] as const);
    return files.length === 0 ? undefined : Object.fromEntries(files);
  }

  /** What an installer does when it removes a staging directory. */
  removeStaged(dir: string): void {
    for (const path of [...this.staged.keys()]) if (path.startsWith(`${dir}/`)) this.staged.delete(path);
  }

  private packageHash(served: Extract<Served, { kind: 'package' }>): string {
    return createHash('sha256').update(JSON.stringify([served.version, served.files])).digest('hex');
  }
}
