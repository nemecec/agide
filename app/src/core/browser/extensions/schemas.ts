import { z } from 'zod';
import type { ServiceId } from '../types';
import { isDottedVersion } from './dottedVersion';
import { PROFILE_BROWSERS } from './profileBrowsers';

/**
 * Schemas of the extension records, of the manifest fields Agide reads and of the command inputs. zod types an optional key as `T | undefined`, which `exactOptionalPropertyTypes` does not accept, so a parsed value is
 * cast to its interface by the caller.
 */

export const SERVICE_IDS = ['jira', 'github', 'notion', 'slack', 'discord', 'web'] as const satisfies readonly ServiceId[];
export const serviceIdSchema = z.enum(SERVICE_IDS);

export const extensionIdSchema = z.string().regex(/^[a-p]{32}$/, 'an extension id is 32 letters from a to p');
export const versionSchema = z.string().refine(isDottedVersion, 'a version is one to four numbers separated by dots, each at most 65535');
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 value is 64 lower-case hex digits');
/** A host pattern as the user typed it; `parseHostPattern` decides whether it is valid, so a settings file never fails as a whole for one bad entry. */
export const hostPatternTextSchema = z.string().min(1).max(260);

/**
 * The bounds of the permission summary. The manifest check (`manifestSubsetSchema`) uses the same numbers, so a manifest that
 * passes it always gives a summary that the record can hold, whether the row is pending or refused.
 */
const BOUNDS = {
  manifestVersion: 10,
  name: 80,
  version: 32,
  defaultLocale: 40,
  key: 2000,
  item: 300,
  permissions: 200,
  hostPermissions: 500,
  contentScriptMatches: 500,
  webAccessibleEntries: 200,
  webAccessibleItems: 200,
  commands: 100,
} as const;

/** The longest text of a refused row's reason. */
export const REFUSAL_TEXT_LIMIT = 1000;

const text = (max: number) => z.string().max(max);
const list = (max: number, item: z.ZodType<string> = text(BOUNDS.item)) => z.array(item).max(max);

export const webAccessibleEntrySchema = z
  .object({ resources: list(BOUNDS.webAccessibleItems), matches: list(BOUNDS.webAccessibleItems), useDynamicUrl: z.boolean() })
  .strict();

export const permissionSummarySchema = z
  .object({
    manifestVersion: z.number().int().min(0).max(BOUNDS.manifestVersion),
    name: text(BOUNDS.name),
    version: text(BOUNDS.version),
    defaultLocale: text(BOUNDS.defaultLocale).optional(),
    key: text(BOUNDS.key).optional(),
    permissions: list(BOUNDS.permissions),
    optionalPermissions: list(BOUNDS.permissions),
    hostPermissions: list(BOUNDS.hostPermissions),
    contentScriptMatches: list(BOUNDS.contentScriptMatches),
    webAccessible: z.array(webAccessibleEntrySchema).max(BOUNDS.webAccessibleEntries),
    commands: list(BOUNDS.commands),
    popup: text(BOUNDS.item).optional(),
  })
  .strict();

export const extensionSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chrome_profile'), profile: z.string().min(1).max(255), writtenAt: z.iso.datetime() }).strict(),
  z.object({ kind: z.literal('ardia_profile'), profile: z.string().min(1).max(255), writtenAt: z.iso.datetime() }).strict(),
  z.object({ kind: z.literal('directory') }).strict(),
]);

export const extensionVersionSchema = z
  .object({
    extensionId: extensionIdSchema,
    version: versionSchema,
    name: text(80),
    dir: z.string().min(1).max(4096),
    source: extensionSourceSchema,
    treeHash: sha256HexSchema,
    manifestSha256: sha256HexSchema,
    permissions: permissionSummarySchema,
    verification: z.enum(['webstore_signature', 'tree_hashes', 'none']),
    state: z.enum(['pending', 'approved', 'previous', 'refused', 'changed']),
    refusal: text(REFUSAL_TEXT_LIMIT).optional(),
    bytes: z.number().int().min(0),
    importedAt: z.iso.datetime(),
    approvedAt: z.iso.datetime().optional(),
  })
  .strict()
  .refine((row) => (row.state === 'refused') === (row.refusal !== undefined), { path: ['refusal'], message: 'a refusal is present exactly when the state is refused' })
  .refine((row) => (row.state !== 'approved' && row.state !== 'previous') || row.approvedAt !== undefined, { path: ['approvedAt'], message: 'an approved or previous row has the time of its approval' })
  .refine((row) => row.dir === `browser-extensions/${row.extensionId}/${row.version}-${row.treeHash.slice(0, 12)}`, { path: ['dir'], message: 'the folder is browser-extensions/<extension id>/<version>-<first 12 hex of the tree hash>' });

export const blockedHostSchema = z
  .object({
    extensionId: extensionIdSchema,
    service: serviceIdSchema,
    host: z.string().min(1).max(253),
    count: z.number().int().min(1),
    firstAt: z.iso.datetime(),
    lastAt: z.iso.datetime(),
  })
  .strict();

const stringOrStrings = z.union([z.string().max(BOUNDS.item), z.record(z.string(), z.unknown())]);

/**
 * The fields of `manifest.json` that Agide reads, with their types and with the bounds of the summary. Other keys are allowed
 * and ignored. A manifest whose read fields have the wrong type or are larger than the summary holds is refused, so that no entry
 * is silently dropped or cut.
 */
export const manifestSubsetSchema = z
  .looseObject({
    manifest_version: z.number().int().min(0).max(BOUNDS.manifestVersion),
    name: z.string().max(2000),
    version: z.string().max(BOUNDS.version),
    default_locale: z.string().max(BOUNDS.defaultLocale).optional(),
    key: z.string().max(BOUNDS.key).optional(),
    permissions: list(BOUNDS.permissions).optional(),
    optional_permissions: list(BOUNDS.permissions).optional(),
    host_permissions: list(BOUNDS.hostPermissions).optional(),
    content_scripts: z.array(z.looseObject({ matches: list(BOUNDS.contentScriptMatches).optional() })).max(200).optional(),
    web_accessible_resources: z
      .array(z.looseObject({ resources: list(BOUNDS.webAccessibleItems).optional(), matches: list(BOUNDS.webAccessibleItems).optional(), use_dynamic_url: z.boolean().optional() }))
      .max(BOUNDS.webAccessibleEntries)
      .optional(),
    commands: z.record(text(BOUNDS.item), z.unknown()).optional(),
    action: z.looseObject({ default_popup: z.string().max(BOUNDS.item).optional(), default_icon: stringOrStrings.optional() }).optional(),
    icons: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((manifest) => new Set(manifest.content_scripts?.flatMap((script) => script.matches ?? [])).size <= BOUNDS.contentScriptMatches, {
    path: ['content_scripts'],
    message: `holds more content script matches than Agide records (at most ${BOUNDS.contentScriptMatches})`,
  })
  .refine((manifest) => Object.keys(manifest.commands ?? {}).length <= BOUNDS.commands, { path: ['commands'], message: `holds more commands than Agide records (at most ${BOUNDS.commands})` });

type ManifestIssue = z.core.$ZodIssue;

/** What the issue says about its field. The messages of the two custom checks of `manifestSubsetSchema` already read as that. */
function problemOf(issue: ManifestIssue | undefined): string {
  if (issue?.code === 'too_big') {
    const limit = String(issue.maximum);
    if (issue.origin === 'array') return `holds more entries than Agide records (at most ${limit})`;
    if (issue.origin === 'string') return `holds longer text than Agide records (at most ${limit} characters)`;
    return `is larger than Agide records (at most ${limit})`;
  }
  if (issue?.code === 'custom') return issue.message;
  return 'has an unexpected form';
}

/** A sentence that says what is wrong with the manifest's read fields, or `undefined` when they have the types Agide expects. */
export function manifestProblem(manifest: unknown): string | undefined {
  const result = manifestSubsetSchema.safeParse(manifest);
  if (result.success) return undefined;
  const found = result.error.issues[0];
  // A key that breaks the key schema reports its own issue below the key; the key is the manifest's text and stays out of the sentence.
  const issue = found?.code === 'invalid_key' ? (found.issues[0] ?? found) : found;
  const path = found?.code === 'invalid_key' ? found.path.slice(0, -1) : (found?.path ?? []);
  const where = path.length === 0 ? 'the manifest' : `"${path.join('.')}"`;
  return `The manifest is not usable: ${where} ${problemOf(issue)}.`;
}

const request = { extensionId: extensionIdSchema };
const row = { ...request, version: versionSchema, treeHash: sha256HexSchema };

export const browserExtensionsStateInput = z.object({}).strict();
export const browserExtensionsScanInput = z.object({}).strict();
export const browserExtensionImportInput = z
  .object({ ...request, browser: z.enum(PROFILE_BROWSERS), profileFolder: z.string().min(1).max(255).regex(/^[^/\\\p{Cc}]+$/u, 'a profile folder is a plain folder name').refine((name) => name !== '.' && name !== '..', 'a profile folder is a plain folder name'), version: versionSchema })
  .strict();
/** The longest time between two scans of the browser profiles: one day. */
export const MAX_SCAN_INTERVAL_MINUTES = 1440;
/** Minutes between two scans of the browser profiles while Agide runs; 0 turns the scans off. */
export const scanIntervalMinutesSchema = z.number().int().min(0).max(MAX_SCAN_INTERVAL_MINUTES);
/** The monitor settings to change: either field or both; a field that is left out keeps its stored value. */
export const browserExtensionsSetMonitorInput = z
  .object({ scanBrowsersAtStart: z.boolean().optional(), scanIntervalMinutes: scanIntervalMinutesSchema.optional() })
  .strict()
  .refine((input) => input.scanBrowsersAtStart !== undefined || input.scanIntervalMinutes !== undefined, 'name at least one setting to change');
export const browserExtensionApproveInput = z.object({ ...row, acceptedPermissions: z.array(z.string().min(1).max(1100)).max(2000) }).strict();
export const browserExtensionDiscardInput = z.object(row).strict();
export const browserExtensionRollbackInput = z.object(request).strict();
export const browserExtensionSetServicesInput = z.object({ ...request, services: z.array(serviceIdSchema).max(SERVICE_IDS.length).refine((services) => new Set(services).size === services.length, 'a service is listed once') }).strict();
export const browserExtensionSetHostsInput = z.object({ ...request, allowHosts: z.array(hostPatternTextSchema).max(100) }).strict();
export const browserExtensionRemoveInput = z.object({ ...request, clearData: z.boolean() }).strict();
export const browserExtensionReloadTabsInput = z.object({ service: serviceIdSchema }).strict();
