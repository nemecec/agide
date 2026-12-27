import { z } from 'zod';
import { ensureDir, readOwnRegularFile, writeFileAtomic } from '../profile/fsio';
import { dirname } from 'node:path';
import type { SetupState } from './types';

export type { SetupState };

/** The file `setup.json` of a profile. Keys it does not know are dropped when it is read. */
export const setupStateSchema = z.object({
  schema: z.literal(1),
  dismissedRepairs: z.array(z.enum(['ssh', 'git'])).optional(),
  seededAt: z.iso.datetime().optional(),
  copy: z
    .object({ appliedAt: z.iso.datetime(), source: z.string().startsWith('/').max(4096) })
    .strict()
    .optional(),
  folderId: z.string().min(1).max(200).optional(),
});

export interface SetupStateStore {
  /** The stored state; empty when nothing is stored. */
  read(): SetupState;
  /** Merges the change into the stored state, stores it and answers the result. */
  update(change: SetupState): SetupState;
}

const STATE_MAX_BYTES = 16 * 1024;
const SCHEMA = 1;
/** The marker of a file that a newer build wrote without a seeding time this build can read. */
const UNKNOWN_SEEDING = new Date(0).toISOString();
const isoTime = z.iso.datetime();

const clean = (state: SetupState): SetupState => ({
  ...(state.dismissedRepairs === undefined ? {} : { dismissedRepairs: state.dismissedRepairs }),
  ...(state.seededAt === undefined ? {} : { seededAt: state.seededAt }),
  ...(state.copy === undefined ? {} : { copy: { appliedAt: state.copy.appliedAt, source: state.copy.source } }),
  ...(state.folderId === undefined ? {} : { folderId: state.folderId }),
});

/** A run without an app root keeps the state in memory. */
export class MemorySetupStateStore implements SetupStateStore {
  private state: SetupState;

  constructor(initial: SetupState = {}) {
    this.state = clean(initial);
  }

  read(): SetupState {
    return this.state;
  }

  update(change: SetupState): SetupState {
    this.state = clean({ ...this.state, ...change });
    return this.state;
  }
}

/**
 * `profiles/<id>/setup.json`, mode 0600, written atomically. A missing, unreadable or invalid file reads as empty and is
 * left as it is until the next write, which replaces it. A JSON object with a `schema` number above the one of this build
 * was written by a newer build: it reads as seeded, and this build never writes it; what a run records stays in memory.
 */
export class FileSetupStateStore implements SetupStateStore {
  private cached: SetupState | undefined;
  private newer = false;

  constructor(private readonly path: string) {}

  read(): SetupState {
    if (this.cached === undefined) this.cached = this.load();
    return this.cached;
  }

  update(change: SetupState): SetupState {
    const next = clean({ ...this.read(), ...change });
    if (this.newer) {
      this.cached = next;
      return next;
    }
    ensureDir(dirname(this.path));
    writeFileAtomic(this.path, `${JSON.stringify({ schema: SCHEMA, ...next }, null, 2)}\n`);
    this.cached = next;
    return next;
  }

  private load(): SetupState {
    const text = readOwnRegularFile(this.path, { maxBytes: STATE_MAX_BYTES });
    if (text === undefined) return {};
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return {};
    }
    const schema = (value as { schema?: unknown } | null)?.schema;
    if (typeof value === 'object' && !Array.isArray(value) && typeof schema === 'number' && schema > SCHEMA) {
      this.newer = true;
      const seededAt = (value as { seededAt?: unknown }).seededAt;
      return { seededAt: isoTime.safeParse(seededAt).success ? (seededAt as string) : UNKNOWN_SEEDING };
    }
    const parsed = setupStateSchema.safeParse(value);
    return parsed.success ? clean(parsed.data as SetupState) : {};
  }
}
