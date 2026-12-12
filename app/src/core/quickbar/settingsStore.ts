import { lstatSync } from 'node:fs';
import { readOwnRegularFile, writeFileAtomic } from '../profile/fsio';
import { quickbarSettingsFileSchema } from './schemas';
import type { QuickbarSettings } from './types';

export interface QuickbarSettingsStore {
  get(): QuickbarSettings;
  /** Writes the setting and answers it. */
  set(modelHelp: boolean): QuickbarSettings;
}

const FILE_MAX_BYTES = 4_096;
const OFF: QuickbarSettings = { modelHelp: false };

const isMissing = (path: string): boolean => {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === 'ENOENT';
  }
};

/**
 * The setting in `profiles/<id>/quickbar.json` (section 6.5). It fails closed: only a file that is missing, as `lstat` tells,
 * turns model help on; a file the app cannot read, or reads without a boolean `modelHelp`, turns it off. A write replaces the
 * file with schema 1. `settings.json` is never read or written here.
 */
export class FileQuickbarSettingsStore implements QuickbarSettingsStore {
  constructor(private readonly path: string) {}

  get(): QuickbarSettings {
    if (isMissing(this.path)) return { modelHelp: true };
    const text = readOwnRegularFile(this.path, { maxBytes: FILE_MAX_BYTES });
    if (text === undefined) return OFF;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return OFF;
    }
    const parsed = quickbarSettingsFileSchema.safeParse(value);
    return parsed.success ? { modelHelp: parsed.data.modelHelp } : OFF;
  }

  set(modelHelp: boolean): QuickbarSettings {
    writeFileAtomic(this.path, `${JSON.stringify({ schema: 1, modelHelp }, null, 2)}\n`);
    return { modelHelp };
  }
}

/** The setting without an app root: in memory, on until changed. */
export class MemoryQuickbarSettingsStore implements QuickbarSettingsStore {
  private modelHelp = true;

  get(): QuickbarSettings {
    return { modelHelp: this.modelHelp };
  }

  set(modelHelp: boolean): QuickbarSettings {
    this.modelHelp = modelHelp;
    return { modelHelp };
  }
}
