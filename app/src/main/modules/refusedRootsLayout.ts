import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { claudeConfigPaths, checkDenyRead } from '../../core/review/capture/checkDenyRead';
import type { RefusedRootsLayout } from '../../core/mounts/index';
import { profileSettingsSchema } from '../../core/profile/schemas';
import { readOwnRegularFile } from '../../core/profile/fsio';
import { profilePaths, type ProfileId, type ProfileService, type ProfileStore } from '../../core/profile/index';
import type { ModuleContext } from '../context';

export interface LayoutSources {
  readonly home: string;
  /** The directory that holds `profiles/` and `registry/`. */
  readonly appRoot: string;
  /** The profile's data directory; its `notes` directory holds file notes. */
  readonly dataDir: string;
  /** The app's logs and crash dumps. */
  readonly protectedReadDirs: readonly string[];
  /** The Claude configuration directories of the profiles that have their own; the default login's (`~/.claude`, `~/.claude.json`) is refused always. */
  readonly claudeConfigDirs: readonly string[];
}

/** A profile's settings file stays far below this; a larger one is skipped. */
const SETTINGS_MAX_BYTES = 1024 * 1024;
/** The Claude directories that the settings files of other profiles named when they were last readable, and the files that are not readable. */
const lastClaudeDirs = new Map<string, string[]>();
const unreadableSettings = new Set<string>();

/** The real path of `path`, or of its nearest existing parent with the rest appended; a path that cannot be resolved stays as given. */
export function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOf(parent), basename(path));
  }
}

/**
 * The places mounts and file notes may not use (0044 section 4.9): the app root, the logs and crash dump directories, the
 * Claude configuration of the default login and of every profile, and the credential locations of `checkDenyRead` (0041,
 * 0042), as real paths, and the profile's notes directory as the one place inside them that holds file notes.
 */
export function buildRefusedRootsLayout(sources: LayoutSources): RefusedRootsLayout {
  const home = realPathOf(sources.home);
  const denied = checkDenyRead({
    agent: undefined,
    appRoot: sources.appRoot,
    appDirs: sources.protectedReadDirs,
    claude: [...claudeConfigPaths({ configured: undefined, home: sources.home }), ...sources.claudeConfigDirs],
    home: sources.home,
  });
  return { home, protectedPaths: [...new Set(denied.map(realPathOf))], fileNoteDirs: [realPathOf(join(sources.dataDir, 'notes'))] };
}

/** The directory that damaged settings still name: the app writes `claudeConfig` near the start of the file, so a cut file often holds it. */
function claudeDirNamedIn(text: string | undefined): string[] {
  const path = /"claudeConfig"\s*:\s*\{[^}]*?"path"\s*:\s*("\/(?:[^"\\]|\\.)*")/.exec(text ?? '')?.[1];
  try {
    return path === undefined ? [] : [JSON.parse(path) as string];
  } catch {
    return [];
  }
}

/**
 * The Claude directories of the other profiles under the app root, from their settings files. Settings that cannot be read count for the
 * directory they last named in this run and for the one their text still names; without either they count for none: only the user adds
 * mounts and file notes, and a damaged file of one profile leaves the folders of the others open. A default directory lies inside the app
 * root, which is refused as a whole.
 */
export function otherProfilesClaudeDirs(appRoot: string, store: Pick<ProfileStore, 'list'>, ownId: ProfileId): string[] {
  const dirs: string[] = [];
  for (const definition of store.list()) {
    if (definition.id === ownId) continue;
    const file = profilePaths(appRoot, definition.id).settings;
    const text = readOwnRegularFile(file, { maxBytes: SETTINGS_MAX_BYTES });
    try {
      if (text === undefined) throw new Error('unreadable');
      const config = profileSettingsSchema.shape.claudeConfig.parse(JSON.parse(text).claudeConfig);
      lastClaudeDirs.set(file, config.mode === 'directory' ? [config.path] : []);
      unreadableSettings.delete(file);
    } catch {
      if (!unreadableSettings.has(file)) console.warn('Invalid profile refusal settings', definition.id);
      unreadableSettings.add(file);
    }
    const named = unreadableSettings.has(file) ? claudeDirNamedIn(readOwnRegularFile(file, { maxBytes: SETTINGS_MAX_BYTES, replaceMalformed: true })) : [];
    dirs.push(...new Set([...(lastClaudeDirs.get(file) ?? []), ...named]));
  }
  return dirs;
}

/** The layout of the running profile, read afresh at each use since a profile's Claude directory can change. Owner: w-mounts. */
export function layoutOf(ctx: ModuleContext, profile: ProfileService): () => RefusedRootsLayout {
  return () => {
    const config = profile.settings().claudeConfig;
    const others = ctx.profile === undefined ? [] : otherProfilesClaudeDirs(ctx.profile.root, profile.store, profile.id);
    return buildRefusedRootsLayout({
      home: homedir(),
      appRoot: ctx.profile?.root ?? ctx.dataDir,
      dataDir: ctx.dataDir,
      protectedReadDirs: ctx.protectedReadDirs ?? [],
      claudeConfigDirs: [...(config.mode === 'directory' ? [config.path] : []), ...others],
    });
  };
}
