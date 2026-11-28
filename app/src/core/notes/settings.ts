import { z } from 'zod';
import type { TierTimings } from '../mounts/types';
import type { AgentWrites, NoteObserve } from './types';

/** Profile settings of notes and mounts (0044 section 4.12). Every key is optional; absent keys read as the defaults. */

const timingsSchema = z
  .object({
    debounceMs: z.number().int().min(10).max(5000).optional(),
    maxWaitMs: z.number().int().min(10).max(60_000).optional(),
    reconcileSeconds: z.number().int().min(10).max(3600).optional(),
    walkSeconds: z.number().int().min(10).max(3600).optional(),
  })
  .strict()
  .refine((value) => value.debounceMs === undefined || value.maxWaitMs === undefined || value.maxWaitMs >= value.debounceMs, 'the latest run of a batch is not before its debounce');

export const notesSettingsSchema = z
  .object({
    suggestFileAtChars: z.number().int().min(100).max(1_000_000).optional(),
    defaultObserve: z.enum(['off', 'on-demand']).optional(),
    defaultAgentWrites: z.enum(['apply', 'review', 'none']).optional(),
    revisionDays: z.number().int().min(1).max(3650).optional(),
    typingRevisionMinutes: z.number().int().min(1).max(1440).optional(),
    /** How long the copy of a note removed on an agent's request stays restorable. */
    recoveryDays: z.number().int().min(1).max(365).optional(),
    mounts: z
      .object({
        maxFileBytes: z.number().int().min(1024).max(100_000_000).optional(),
        maxEntriesPerDirectory: z.number().int().min(10).max(100_000).optional(),
        maxScanEntries: z.number().int().min(1000).max(5_000_000).optional(),
        rescanEventThreshold: z.number().int().min(10).max(100_000).optional(),
        watch: z
          .object({
            liveMaxEntries: z.number().int().min(10).max(1_000_000).optional(),
            live: timingsSchema.optional(),
            relaxed: timingsSchema.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type NotesSettingsInput = z.infer<typeof notesSettingsSchema>;

export interface MountSettings {
  readonly maxFileBytes: number;
  readonly maxEntriesPerDirectory: number;
  readonly maxScanEntries: number;
  readonly rescanEventThreshold: number;
  readonly watch: {
    /** Up to this many entries a mount is `live`; it returns to `live` below 90 % of it. */
    readonly liveMaxEntries: number;
    readonly live: TierTimings;
    readonly relaxed: TierTimings;
  };
}

export interface NotesSettings {
  readonly suggestFileAtChars: number;
  readonly defaultObserve: NoteObserve;
  readonly defaultAgentWrites: AgentWrites;
  readonly revisionDays: number;
  readonly typingRevisionMinutes: number;
  readonly recoveryDays: number;
  readonly mounts: MountSettings;
}

export const DEFAULT_NOTES_SETTINGS: NotesSettings = {
  suggestFileAtChars: 3000,
  defaultObserve: 'on-demand',
  defaultAgentWrites: 'review',
  revisionDays: 90,
  typingRevisionMinutes: 10,
  recoveryDays: 30,
  mounts: {
    maxFileBytes: 5 * 1024 * 1024,
    maxEntriesPerDirectory: 5000,
    maxScanEntries: 200_000,
    rescanEventThreshold: 1000,
    watch: {
      liveMaxEntries: 1000,
      live: { debounceMs: 30, maxWaitMs: 150, reconcileSeconds: 30, walkSeconds: 30 },
      relaxed: { debounceMs: 250, maxWaitMs: 2000, reconcileSeconds: 300, walkSeconds: 1800 },
    },
  },
};

type TimingsInput = z.infer<typeof timingsSchema>;

/** A debounce that a profile raised above the default latest run lifts the latest run with it. */
function resolveTimings(input: TimingsInput | undefined, defaults: TierTimings): TierTimings {
  const debounceMs = input?.debounceMs ?? defaults.debounceMs;
  return {
    debounceMs,
    maxWaitMs: Math.max(input?.maxWaitMs ?? defaults.maxWaitMs, debounceMs),
    reconcileSeconds: input?.reconcileSeconds ?? defaults.reconcileSeconds,
    walkSeconds: input?.walkSeconds ?? defaults.walkSeconds,
  };
}

export function resolveNotesSettings(input: NotesSettingsInput | undefined): NotesSettings {
  const d = DEFAULT_NOTES_SETTINGS;
  const mounts = input?.mounts;
  return {
    suggestFileAtChars: input?.suggestFileAtChars ?? d.suggestFileAtChars,
    defaultObserve: input?.defaultObserve ?? d.defaultObserve,
    defaultAgentWrites: input?.defaultAgentWrites ?? d.defaultAgentWrites,
    revisionDays: input?.revisionDays ?? d.revisionDays,
    typingRevisionMinutes: input?.typingRevisionMinutes ?? d.typingRevisionMinutes,
    recoveryDays: input?.recoveryDays ?? d.recoveryDays,
    mounts: {
      maxFileBytes: mounts?.maxFileBytes ?? d.mounts.maxFileBytes,
      maxEntriesPerDirectory: mounts?.maxEntriesPerDirectory ?? d.mounts.maxEntriesPerDirectory,
      maxScanEntries: mounts?.maxScanEntries ?? d.mounts.maxScanEntries,
      rescanEventThreshold: mounts?.rescanEventThreshold ?? d.mounts.rescanEventThreshold,
      watch: {
        liveMaxEntries: mounts?.watch?.liveMaxEntries ?? d.mounts.watch.liveMaxEntries,
        live: resolveTimings(mounts?.watch?.live, d.mounts.watch.live),
        relaxed: resolveTimings(mounts?.watch?.relaxed, d.mounts.watch.relaxed),
      },
    },
  };
}
