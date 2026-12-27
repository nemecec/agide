import { TranscriptDirectories } from '../../core/session/TranscriptDirectories';
import type { ModuleContext, ModuleHandle } from '../context';
import type { TreeService } from '../../core/tree/types';
import type { AssistantRegistry, AssistantHandle } from '../../core/assistant';
import type { SessionService } from '../../core/session/types';
import type { ProfileService } from '../../core/profile/types';
import type { BrowserService } from '../../core/browser/types';
import type { ProposalService } from '../../core/proposals';
import { type ReaderService, SqliteReaderService, readerEnv, createReaderHandlers, registerReaderCommands, createFetchMaterial, ghExec } from '../../core/readers';
import { databaseFile } from '../../core/store';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { profilePaths, claudeConfigDirOf } from '../../core/profile';
import { profileLaunchSpec } from '../../core/session';
import { GhPullRequestReader } from '../../core/tasks/GhPullRequestReader';
export interface ReadersModuleDeps { readonly tree: TreeService; readonly registry: AssistantRegistry; readonly assistant: AssistantHandle; readonly sessions: SessionService; readonly profile: ProfileService; readonly browser: BrowserService; readonly proposals: ProposalService; }
export function init(ctx: ModuleContext, deps: ReadersModuleDeps): ModuleHandle<ReaderService> {
  const { profile, sessions, tree, registry, assistant, browser, proposals } = deps;
  const env = (): Record<string, string> => {
    const location = profile.settings().claudeConfig;
    return readerEnv(process.env, location.mode === 'directory' ? location.path : undefined);
  };
  const paths = profilePaths(ctx.profile?.root ?? ctx.dataDir, profile.id);
  const launchEnv = (): NodeJS.ProcessEnv => profileLaunchSpec(profile.settings(), paths, process.env).env;
  const directories = new TranscriptDirectories(ctx.db);
  const claudeDir = (sessionId: string): string | undefined => directories.directory(sessionId, () => {
    const { claudeConfig, isolation } = profile.settings();
    return claudeConfigDirOf({ ok: true, claudeConfig, provider: isolation.provider }, { home: process.env['HOME'] || homedir(), profileData: dirname(databaseFile(ctx.db) ?? '') });
  });
  const log = (message: unknown): void => console.error('Assistant reader:', message);
  const service = new SqliteReaderService({ db: ctx.db, tree, registry, handle: assistant, sessions, env, emit: event => ctx.events.emit(event), log,
    fetch: createFetchMaterial({ pullRequests: signal => new GhPullRequestReader({ env: launchEnv, exec: ghExec(signal) }), readerText: (leafId, reader, signal) => browser.readerText(leafId, reader, signal), claudeDir, forkOf: id => sessions.get(id)?.forkFrom, log }),
  });
  proposals.connectReaders(id => service.suggestion(id));
  const off = registerReaderCommands(ctx.commands, createReaderHandlers({ service, registry }));
  const unlisten = ctx.events.onAny(event => service.onEvent(event));
  return { service, dispose: async () => { off(); unlisten(); await service.dispose(); } };
}
