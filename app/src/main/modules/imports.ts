import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AssistantRegistry } from '../../core/assistant/index';
import { nodeClaudeFs, type ClaudeFs } from '../../core/claudefs/index';
import { notBuiltHandlers } from '../../core/commands/commandTable';
import { CommandError } from '../../core/commands/types';
import { IMPORT_COMMANDS, registerImportCommands } from '../../core/import/commands';
import { createImportHandlers, profileTarget } from '../../core/import/handlers';
import { ImportLogOpenError, openImportLog } from '../../core/import/log';
import type { SourceHandlers } from '../../core/import/sourceHandlers';
import { createImportPlacesStore, createSourceFinder, createSourceHandlers, createTranscriptScanner, readSourceAccount, type SourceHandlerDeps } from '../../core/import/sources/index';
import type { ReadClaudeLocation } from '../../core/import/types';
import { ImportWorker, type ImportWorkerDeps } from '../../core/import/worker/ImportWorker';
import { JobError, type ImportSources } from '../../core/import/worker/transcript';
import { claudeConfigDirOf, profilePaths, readClaudeLocation, type ProfileService } from '../../core/profile/index';
import { projectFolderOf, type SessionService } from '../../core/session/index';
import { TreeError, type TreeService } from '../../core/tree/index';
import { checkPlacement } from '../../core/tree/limits';
import type { ModuleContext, ModuleHandle } from '../context';
import type { SessionLabelHandlers } from './sessionLabels';
import type { SessionModuleHandle } from './session';

export interface ImportSourceBindings extends ImportSources {
  sourceHandlers: SourceHandlers & { dispose?(): void };
}

export interface ImportsDeps {
  profile: ProfileService;
  tree: TreeService;
  sessions: SessionService;
  createSessionWithLeaf: SessionModuleHandle['createSessionWithLeaf'];
  refs: {
    labelHandlers: SessionLabelHandlers;
    scanTranscript: ImportWorkerDeps['scanRefs'];
    projectKeys: ImportWorkerDeps['projectKeys'];
  };
  home?: string;
  fs?: ClaudeFs;
  now?: () => number;
  every?: ImportWorkerDeps['every'];
  createSources?(inputs: SourceHandlerDeps): ImportSourceBindings;
  /** Tells the sessions of the assistant apart. */
  registry: AssistantRegistry;
}

export function importSources(inputs: SourceHandlerDeps): ImportSourceBindings {
  const finder = createSourceFinder(inputs);
  return {
    fs: inputs.fs,
    finder,
    places: createImportPlacesStore(inputs),
    scanner: createTranscriptScanner(inputs, finder),
    sourceFolder: source => finder.details(source)?.folder,
    sourceHandlers: createSourceHandlers(inputs),
  };
}

function disabled(ctx: ModuleContext, error: ImportLogOpenError, labelHandlers: SessionLabelHandlers): ModuleHandle<undefined> {
  const fail = () => { throw new CommandError('refused', error.message, { reason: error.reason }); };
  const unavailable = Object.keys(IMPORT_COMMANDS).filter(id => id.startsWith('import_')).map(id => [id, fail]);
  const handlers = { ...notBuiltHandlers(IMPORT_COMMANDS), ...Object.fromEntries(unavailable), ...labelHandlers };
  return { service: undefined, dispose: registerImportCommands(ctx.commands, handlers) };
}

export function init(ctx: ModuleContext, options: ImportsDeps): ModuleHandle<undefined> {
  const { profile, tree, sessions } = options;
  const root = ctx.profile?.root ?? ctx.dataDir;
  const home = options.home ?? homedir();
  const fs = options.fs ?? nodeClaudeFs;
  const now = options.now ?? Date.now;
  let log;
  try {
    log = openImportLog(root, () => new Date(now()));
  } catch (error) {
    if (error instanceof ImportLogOpenError) return disabled(ctx, error, options.refs.labelHandlers);
    throw error;
  }

  const read: ReadClaudeLocation = (rootPath, id) => {
    if (ctx.profile || id !== profile.id) return readClaudeLocation(rootPath, id);
    const { claudeConfig, isolation } = profile.settings();
    return { ok: true, claudeConfig, provider: isolation.provider };
  };
  const target = (id: string) => profileTarget(root, id, home, read, claudeConfigDirOf);
  const loginIn = (folder: string | undefined) => folder ? readSourceAccount(fs, home, fs.realpath(folder) ?? folder)?.email : undefined;
  const sessionIndex = () => new Map(sessions.list().map(session => [session.id.toLowerCase(), session]));
  const sessionMembership: SourceHandlerDeps['sessionMembership'] = profileId => {
    if (profileId !== profile.id) return () => false;
    const index = sessionIndex();
    return id => index.has(id.toLowerCase());
  };
  let deps: ImportSourceBindings | undefined;
  let unregister: (() => void) | undefined;
  try {
    deps = (options.createSources ?? importSources)({
      fs, home, importsDir: join(root, 'imports'), importedIds: ids => log.importedIds(ids),
      profileFolders: () => profile.store.list().flatMap(({ id }) => {
        const location = read(root, id);
        if (!location.ok || location.claudeConfig.mode !== 'directory') return [];
        const path = claudeConfigDirOf(location, { home, profileData: profilePaths(root, id).data });
        return path ? [{ profileId: id, path }] : [];
      }),
      profileOfFolder: folder => profile.store.list().find(({ id }) => {
        const path = target(id).folder;
        return path !== undefined && fs.realpath(path) === folder;
      })?.id,
      target: id => {
        const { folder, refusesDirectory } = target(id);
        return { loginEmail: loginIn(folder), refusesDirectory };
      },
      profileId: profile.id, ownFolder: () => target(profile.id).folder,
      sessionMembership,
      chooseDirectory: () => {
        const desktop = ctx.desktop;
        return desktop && 'chooseDirectory' in desktop && typeof desktop.chooseDirectory === 'function' ? desktop.chooseDirectory() : Promise.resolve(undefined);
      },
    });
    const worker = new ImportWorker({
      ...deps, log, profileId: profile.id, target, projectFolderOf, now,
      createSessionWithLeaf: options.createSessionWithLeaf,
      scanRefs: options.refs.scanTranscript, projectKeys: options.refs.projectKeys,
      storedSessions: () => {
        const index = sessionIndex();
        return id => {
          const session = index.get(id.toLowerCase());
          if (!session) return undefined;
          const leaf = tree.children(session.folderId).find(n => n.kind === 'leaf' && n.surfaceType === 'claude-session' && n.surfaceId === session.id);
          return { ...(session.importId && { importId: session.importId }), ...(leaf && { leafId: leaf.id }) };
        };
      },
      selectFolder: row => {
        const folderId = log.folderFor(row, () => tree.createFolder({ title: row.folderTitle ?? 'Imported', titleSource: 'external' }).id);
        if (tree.get(folderId)?.kind !== 'folder') throw new JobError('folder_gone');
        try { checkPlacement(id => tree.get(id), folderId); }
        catch (error) {
          if (error instanceof TreeError && error.code === 'depth_limit') throw new JobError('folder_depth_limit');
          throw error;
        }
        return folderId;
      },
      publish: event => ctx.events.emit(event),
      every: options.every ?? ((ms, fn) => {
        const timer = setInterval(fn, ms);
        timer.unref();
        return () => clearInterval(timer);
      }),
      isAssistantSession: (id) => options.registry.isAssistantSession(id),
    });
    const ownHandlers = createImportHandlers({
      sources: deps, log, profileId: profile.id, profiles: () => profile.store.list(), target, loginEmail: id => loginIn(target(id).folder), sessionMembership,
      folderExists: id => {
        const node = tree.get(id);
        if (node?.sealedBy !== undefined) throw new CommandError('invalid_input', 'A sealed folder cannot receive imported sessions. Choose another destination.', { reason: 'invalid_folder' });
        if (node?.kind !== 'folder') return false;
        try { checkPlacement(nodeId => tree.get(nodeId), id); }
        catch (error) {
          if (error instanceof TreeError) throw new CommandError('invalid_input', error.message, { reason: 'invalid_folder' });
          throw error;
        }
        return true;
      },
      changed: (ids, wake) => {
        worker.changed(ids);
        if (wake) void worker.requestWork();
      },
      isAssistantSession: (id) => options.registry.isAssistantSession(id),
    });
    const sourceHandlers = deps.sourceHandlers;
    unregister = registerImportCommands(ctx.commands, {
      ...notBuiltHandlers(IMPORT_COMMANDS), ...sourceHandlers, ...ownHandlers, ...options.refs.labelHandlers,
      async import_candidates(input, context) {
        if (process.env.AGIDE_HIDDEN === '1') {
          const hooks = (globalThis as { __agideTestHooks?: { beforeCandidateScan?: (signal?: AbortSignal) => Promise<void> } }).__agideTestHooks;
          if (hooks?.beforeCandidateScan) await hooks.beforeCandidateScan(context.signal);
        }
        return sourceHandlers.import_candidates(input, context);
      },
    });
    void worker.start();
    return {
      service: undefined,
      dispose: async () => {
        unregister?.();
        sourceHandlers.dispose?.();
        try { await worker.dispose(); } finally { log.close(); }
      },
    };
  } catch (error) {
    unregister?.();
    deps?.sourceHandlers.dispose?.();
    log.close();
    throw error;
  }
}
