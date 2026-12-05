import { z } from 'zod';
import type { ServiceId } from '../types';
import { catalogEntry } from './catalog';
import { parseHostPattern } from './hostRules';
import { extensionIdSchema, hostPatternTextSchema, scanIntervalMinutesSchema, serviceIdSchema } from './schemas';
import type { CatalogEntry, ExtensionId, HostPattern } from './types';

/**
 * `ProfileSettings.browserExtensions`: the user's intent. Main reads it synchronously at start, before the
 * first view of a service loads. Facts with history live in the tables of `extensionsMigrations`.
 */
export const browserExtensionSettingsSchema = z
  .object({
    /** Per catalog id. An id that is absent is off in every service. */
    enabled: z
      .record(
        extensionIdSchema,
        z
          .object({
            /** Services whose session loads the extension. Default: none. */
            services: z.array(serviceIdSchema).max(6).optional(),
            /** Hosts the extension's own requests may reach. Default: the catalog's `defaultAllowHosts`. */
            allowHosts: z.array(hostPatternTextSchema).max(100).optional(),
          })
          .strict(),
      )
      .optional(),
    /** A version whose folder the browser wrote longer ago than this shows a warning. Default 90, bounds 14 to 365. */
    staleAfterDays: z.number().int().min(14).max(365).optional(),
    /** Look for newer versions in the Chrome and Ardia profiles at each start once an extension was imported. Default true. */
    scanBrowsersAtStart: z.boolean().optional(),
    /** Minutes between two scans of the Chrome and Ardia profiles while Agide runs. Default 60; 0 turns the scans off; at most 1440. */
    scanIntervalMinutes: scanIntervalMinutesSchema.optional(),
  })
  .strict();

export type BrowserExtensionSettingsInput = z.infer<typeof browserExtensionSettingsSchema>;

export interface ResolvedExtensionSettings {
  readonly enabled: Readonly<Record<ExtensionId, { readonly services: readonly ServiceId[]; readonly allowHosts: readonly HostPattern[] }>>;
  readonly staleAfterDays: number;
  readonly scanBrowsersAtStart: boolean;
  readonly scanIntervalMinutes: number;
}

export const DEFAULT_EXTENSION_SETTINGS: ResolvedExtensionSettings = {
  enabled: {},
  staleAfterDays: 90,
  scanBrowsersAtStart: true,
  scanIntervalMinutes: 60,
};

/** A host list as stored: each pattern valid, in its canonical spelling and once. Others are dropped, not reported. */
function usablePatterns(patterns: readonly string[]): HostPattern[] {
  const kept: HostPattern[] = [];
  for (const pattern of patterns) {
    const parsed = parseHostPattern(pattern);
    if (parsed.ok && parsed.pattern === pattern && !kept.includes(pattern)) kept.push(pattern);
  }
  return kept;
}

/**
 * Absent keys read as the defaults. An id that `lookup` does not know, which cannot have been imported, is left out. The lookup is
 * the program's catalog unless the caller has a catalog of its own, such as the run's.
 */
export function resolveExtensionSettings(input: BrowserExtensionSettingsInput | undefined, lookup: (id: ExtensionId) => CatalogEntry | undefined = catalogEntry): ResolvedExtensionSettings {
  const enabled: Record<ExtensionId, { services: readonly ServiceId[]; allowHosts: readonly HostPattern[] }> = {};
  for (const [id, entry] of Object.entries(input?.enabled ?? {})) {
    const catalog = lookup(id);
    if (catalog === undefined) continue;
    enabled[id] = {
      services: [...new Set(entry.services ?? [])],
      allowHosts: entry.allowHosts === undefined ? catalog.defaultAllowHosts : usablePatterns(entry.allowHosts),
    };
  }
  return {
    enabled,
    staleAfterDays: input?.staleAfterDays ?? DEFAULT_EXTENSION_SETTINGS.staleAfterDays,
    scanBrowsersAtStart: input?.scanBrowsersAtStart ?? DEFAULT_EXTENSION_SETTINGS.scanBrowsersAtStart,
    scanIntervalMinutes: input?.scanIntervalMinutes ?? DEFAULT_EXTENSION_SETTINGS.scanIntervalMinutes,
  };
}
