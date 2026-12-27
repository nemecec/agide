import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, cpSync, existsSync, fchmodSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, relative } from 'node:path';
import { ensureDir, sleepSync, writeFileAtomic } from './fsio';
import { profilePaths, rootPaths, type ProfilePaths } from './paths';
import { defaultSettings } from './schemas';
import { processLiveness } from './registryStatus';
import { renderGitConfig, updateGitConfig, renderSshConfig } from './toolFiles';
import { DEFAULT_PROFILE_ID, type ProfileDefinition, type ProfileSettings } from './types';

export type MigrationResult =
  /** `profiles/` existed already or this call created it. */
  | { readonly status: 'ready' }
  /** A milestone 1 process holds the root: the caller shows a notice and exits. */
  | { readonly status: 'busy' };

export interface MigrationOptions {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly isAlive?: (pid: number) => boolean;
  readonly pid?: number;
  /** How long to wait for another process that holds the guard, and for one that holds `migrate.lock`. Default 30 seconds. */
  readonly waitMs?: number;
}

const STAGING = /^profiles\.migrating(?:\.\d+)?(?:\.discard-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/;

/** Files of milestone 1 at the root that belong to the default profile's data directory. */
const M1_FILES = ['app.db', 'app.db-wal', 'app.db-shm'];
/** `Partitions` holds the browser surfaces' persist:<service> state, so a default profile keeps its browser logins. */
const M1_DIRECTORIES = ['session-events', 'Partitions'];

/**
 * On the first start of the profile build, creates `profiles/default/` from the milestone 1 data at the root
 * (design 0022 section 1). With milestone 1 data the default profile adopts the login the app sees: a
 * `CLAUDE_CONFIG_DIR` in the environment is stored in the settings, since an app started from the Finder has no
 * shell environment. A root without milestone 1 data gets a default profile that owns its Claude folder and its
 * tool credentials like a created profile, and `CLAUDE_CONFIG_DIR` of the environment is ignored (0052 section 2).
 *
 * The profile is built in `profiles.migrating.<pid>/` and renamed to `profiles/` last. Milestone 1 files are copied,
 * and removed only after the rename, so a crash never loses them. A SQLite writer lock on `migrate.guard.sqlite`, which the
 * operating system releases when its holder ends, excludes simultaneous migrations. `migrate.lock` says the same to a build
 * that does not know the guard.
 */
export function ensureProfilesRoot(options: MigrationOptions): MigrationResult {
  const paths = rootPaths(options.root);
  const isAlive = options.isAlive ?? processLiveness.isAlive;
  const pid = options.pid ?? process.pid;
  ensureDir(options.root);
  const published = profilesExist(paths.profiles);
  const complete = published && !existsSync(join(paths.profiles, DEFAULT_PROFILE_ID, 'migration-sources.json'));
  const publications = readdirSync(options.root).filter(name => /^migrate\.lock\.\d+$/.test(name));
  if (publications.length === 0 && complete && !readdirSync(options.root).some(name => STAGING.test(name)) && !existsSync(paths.migrateLock) && !existsSync(join(options.root, 'migrate.guard.sqlite-journal'))) return { status: 'ready' };
  if (!published && milestoneOneProcessRuns(options.root, pid, isAlive)) return { status: 'busy' };
  const waitMs = Math.max(0, Math.floor(options.waitMs ?? 30_000));
  const guard = openGuard(join(options.root, 'migrate.guard.sqlite'));
  try {
    guard.exec(`PRAGMA busy_timeout = ${waitMs}`);
    try { guard.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if (/database is locked|database is busy/.test(String(error))) throw new Error('the profile migration of another process did not finish', { cause: error });
      throw error;
    }
    for (const name of publications) {
      if (!isAlive(Number(name.split('.').at(-1)))) rmSync(join(options.root, name), { force: true });
    }
    try { takeLock(paths.migrateLock, { pid, isAlive, waitMs: existsSync(paths.profiles) ? 0 : waitMs }); }
    catch (error) {
      // Published profiles can open while cleanup waits for the lock.
      if (existsSync(paths.profiles)) return { status: 'ready' };
      throw error;
    }
    try {
      for (const name of readdirSync(options.root)) {
        if (STAGING.test(name)) {
          const path = join(options.root, name);
          try {
            if (name.includes('.discard-')) rmSync(path, { recursive: true, force: true });
            else discardStaging(path);
          } catch (error) {
            if (!complete) throw error;
            console.warn('profile staging cleanup failed', path, error);
          }
        }
      }
      if (!profilesExist(paths.profiles)) migrate(options);
      const marker = join(paths.profiles, DEFAULT_PROFILE_ID, 'migration-sources.json');
      if (existsSync(marker)) {
        const sources: unknown = JSON.parse(readFileSync(marker, 'utf8'));
        if (!Array.isArray(sources) || sources.some(name => ![...M1_FILES, ...M1_DIRECTORIES].includes(name))) throw new Error('invalid migration sources');
        for (const name of sources) rmSync(join(options.root, name), { recursive: true, force: true });
        unlinkSync(marker);
      }
    } finally {
      removeQuietly(paths.migrateLock);
    }
    return { status: 'ready' };
  } finally { guard.close(); }
}

/** The guard holds no data, so content is damage. It is emptied in place: every process must lock the same file. */
function openGuard(path: string): DatabaseSync {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    ftruncateSync(fd);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path);
}

interface LockOptions {
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly waitMs: number;
}

/** Creates `migrate.lock` under the guard, after a build that does not know the guard is done with it. */
function takeLock(lock: string, options: LockOptions): void {
  const temporary = `${lock}.${options.pid}`;
  rmSync(temporary, { force: true });
  try {
    writeFileSync(temporary, String(options.pid), { flag: 'wx', mode: 0o600 });
    const deadline = Date.now() + options.waitMs;
    for (;;) {
      try {
        try { linkSync(temporary, lock); }
        catch (error) {
          if (!['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          // Without hard links the lock is empty until its pid is in it. The builds that know the guard wait for each other there.
          writeFileSync(lock, String(options.pid), { flag: 'wx', mode: 0o600 });
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (olderBuildMigrates(lock, options)) {
        if (Date.now() >= deadline) throw lockHeld(lock);
        sleepSync(50);
      } else reclaimLock(lock, options);
    }
  } finally { rmSync(temporary, { force: true }); }
}

const lockHeld = (lock: string): Error => new Error(`Another process holds ${lock} for the migration of the profiles. Quit every other Agide and start again; when none runs, remove that file.`);

/** Takes a leftover away in one step and looks at it again: its holder can change after the first read. */
function reclaimLock(lock: string, options: LockOptions): void {
  const taken = `${lock}.stale-${randomUUID()}`;
  try { renameSync(lock, taken); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (olderBuildMigrates(taken, options)) {
    try { linkSync(taken, lock); } catch { /* A competing publisher may have filled the name. */ }
    throw lockHeld(lock);
  }
  rmSync(taken, { recursive: true, force: true });
}

/** A process writes its pid right after it made the file, so a lock without one counts for this long. */
const EMPTY_LOCK_MS = 1_000;

/** Whether the lock can be the one of an older build at work: it has the pid of a living process, or is about to get one. */
function olderBuildMigrates(lock: string, { pid, isAlive }: LockOptions): boolean {
  try {
    const info = lstatSync(lock);
    if (!info.isFile()) return false;
    const holder = readFileSync(lock, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(holder)) return Math.abs(Date.now() - info.mtimeMs) < EMPTY_LOCK_MS;
    return Number(holder) !== pid && isAlive(Number(holder));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Detach the entire tree before removing any file a publisher could rename. */
function discardStaging(path: string): void {
  const taken = `${path}.discard-${randomUUID()}`;
  try { renameSync(path, taken); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  rmSync(taken, { recursive: true, force: true });
}

/**
 * Whether the profiles folder is there, also behind a link that the user made. A file or a link without a target is an error.
 * The entry comes first: another build can publish the folder between the two looks.
 */
function profilesExist(path: string): boolean {
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) return true;
  throw new Error(`${path} is not a folder, so the profiles cannot be kept there.`);
}

function migrate(options: MigrationOptions): void {
  const paths = rootPaths(options.root);
  const staging = `${paths.migrating}.${options.pid ?? process.pid}`;
  discardStaging(paths.migrating);
  discardStaging(staging);
  const dir = join(staging, DEFAULT_PROFILE_ID);
  const data = join(dir, 'data');
  mkdirSync(staging, { mode: 0o700 });
  chmodSync(staging, 0o700);
  for (const path of [dir, data]) ensureDir(path);

  const copied: string[] = [];
  for (const name of M1_FILES) {
    const source = join(options.root, name);
    if (existsSync(source)) {
      cpSync(source, join(data, name));
      copied.push(source);
    }
  }
  for (const name of M1_DIRECTORIES) {
    const source = join(options.root, name);
    if (existsSync(source)) {
      cpSync(source, join(data, name), { recursive: true });
      copied.push(source);
    }
  }

  const finalPaths = profilePaths(options.root, DEFAULT_PROFILE_ID);
  let settings: ProfileSettings;
  if (copied.length === 0) {
    settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: finalPaths.claude });
    writeOwnFolders(settings, finalPaths, dir);
  } else {
    const inherited = options.env['CLAUDE_CONFIG_DIR'];
    settings = {
      ...defaultSettings({ isDefaultProfile: true, claudeConfigDir: '' }),
      ...(inherited && inherited.startsWith('/') ? { claudeConfig: { mode: 'directory' as const, path: inherited } } : {}),
    };
  }
  const definition: ProfileDefinition = {
    schema: 1,
    id: DEFAULT_PROFILE_ID,
    name: 'Default',
    colour: '#5b7fa6',
    createdAt: (options.now?.() ?? new Date()).toISOString(),
  };
  writeFileAtomic(join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  writeFileAtomic(join(dir, 'profile.json'), `${JSON.stringify(definition, null, 2)}\n`);

  writeFileAtomic(join(dir, 'migration-sources.json'), JSON.stringify(copied.map(source => relative(options.root, source))));
  try {
    renameSync(staging, paths.profiles);
  } catch (error) {
    // Another process finished the migration first; its profiles directory stands and the sources are its to remove.
    discardStaging(staging);
    if (profilesExist(paths.profiles)) return;
    throw error;
  }
  for (const source of copied) rmSync(source, { recursive: true, force: true });
}

/**
 * The folders and generated files that `FileProfileStore.create` makes for a profile, written under `stage`, the
 * staging directory that is renamed to the profile's directory. The files name the final paths.
 */
function writeOwnFolders(settings: ProfileSettings, paths: ProfilePaths, stage: string): void {
  const staged = (path: string): string => join(stage, relative(paths.dir, path));
  for (const dir of [paths.claude, paths.tools.gh, paths.tools.docker, dirname(paths.tools.awsConfig)]) ensureDir(staged(dir));
  writeFileAtomic(staged(paths.tools.gitconfig), updateGitConfig('', renderGitConfig(settings, paths)));
  writeFileAtomic(staged(paths.tools.sshConfig), renderSshConfig(settings, paths));
}

/** Chromium's `SingletonLock` at the root is a symbolic link `<host>-<pid>` while a milestone 1 process runs. */
function milestoneOneProcessRuns(root: string, ownPid: number, isAlive: (pid: number) => boolean): boolean {
  const lock = join(root, 'SingletonLock');
  try {
    if (!lstatSync(lock).isSymbolicLink()) return false;
    const pid = Number(readlinkSync(lock).split('-').at(-1));
    return Number.isInteger(pid) && pid > 0 && pid !== ownPid && isAlive(pid);
  } catch {
    return false;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
