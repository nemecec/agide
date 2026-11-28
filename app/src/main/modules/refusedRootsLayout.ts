import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { claudeConfigPaths, checkDenyRead } from '../../core/review/capture/checkDenyRead';
import type { RefusedRootsLayout } from '../../core/mounts/index';
import type { ProfileService } from '../../core/profile/index';
import type { ModuleContext } from '../context';

export interface LayoutSources {
  readonly home: string;
  /** The directory that holds `profiles/` and `registry/`. */
  readonly appRoot: string;
  /** The profile's data directory; its `notes` directory holds file notes. */
  readonly dataDir: string;
  /** The app's logs and crash dumps. */
  readonly protectedReadDirs: readonly string[];
  /** The Claude configuration directory of the profile, or `undefined` for the default login (`~/.claude`). */
  readonly claudeConfigDir: string | undefined;
}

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
 * Claude configuration of the profile and the credential locations of `checkDenyRead` (0041, 0042), as real paths, and the
 * profile's notes directory as the one place inside them that holds file notes.
 */
export function buildRefusedRootsLayout(sources: LayoutSources): RefusedRootsLayout {
  const home = realPathOf(sources.home);
  const denied = checkDenyRead({
    agent: undefined,
    appRoot: sources.appRoot,
    appDirs: sources.protectedReadDirs,
    claude: claudeConfigPaths({ configured: sources.claudeConfigDir, home: sources.home }),
    home: sources.home,
  });
  return { home, protectedPaths: [...new Set(denied.map(realPathOf))], fileNoteDirs: [realPathOf(join(sources.dataDir, 'notes'))] };
}

/** The layout of the running profile, read afresh at each use since the profile's Claude directory can change. Owner: w-mounts. */
export function layoutOf(ctx: ModuleContext, profile: ProfileService): () => RefusedRootsLayout {
  return () => {
    const config = profile.settings().claudeConfig;
    return buildRefusedRootsLayout({
      home: homedir(),
      appRoot: ctx.profile?.root ?? ctx.dataDir,
      dataDir: ctx.dataDir,
      protectedReadDirs: ctx.protectedReadDirs ?? [],
      claudeConfigDir: config.mode === 'directory' ? config.path : undefined,
    });
  };
}
