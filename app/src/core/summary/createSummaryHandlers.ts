import { TranscriptDirectories } from '../session/TranscriptDirectories';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CommandError } from '../commands/types';
import type { AppEventBus } from '../events/index';
import type { InboxService } from '../inbox/types';
import { claudeConfigDirOf, type ProfileService } from '../profile/index';
import type { SessionService } from '../session/index';
import { databaseFile, type Database } from '../store/index';
import type { TreeService } from '../tree/index';
import { ClaudeSessionSummarizer, SummaryError, type SummaryOutcome } from './ClaudeSessionSummarizer';
import { SummaryStore } from './SummaryStore';
import { summaryEnv } from './summaryEnv';
import type { SummaryCommandHandlers } from './summaryCommands';
import type { SummaryProcess } from './summaryProcess';
import { locateTranscript } from './transcriptLocation';
import type { SessionSummaryView, SummaryRequest } from './types';

/** What the handlers of the summary commands may use. The inbox module passes all of it, so w-summary fills this file and edits no module file. */
export interface SummaryHandlerDeps {
  readonly db: Database;
  readonly events: AppEventBus;
  readonly inbox: InboxService;
  readonly tree: TreeService;
  readonly sessions: SessionService;
  /** The summarizer runs with the profile's `CLAUDE_CONFIG_DIR`, one run at a time per profile (0043 section 4.7). */
  readonly profile: ProfileService;
}

/** What a test replaces: the generator, the environment it starts from and where a transcript is looked for. */
export interface SummaryHandlerOptions {
  readonly summarizer?: { summarize(request: SummaryRequest): Promise<SummaryOutcome>; dispose?(): void | Promise<void> };
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Replaces the process that starts the CLI, for the generator the handlers build when no `summarizer` is given. */
  readonly run?: SummaryProcess;
  readonly now?: () => Date;
  readonly dailyCap?: number;
}

const ERROR_CODES = { cap: 'limit_reached', no_input: 'not_found', failed: 'failed' } as const;

function transcriptSize(path: unknown): number | undefined {
  if (typeof path !== 'string') return undefined;
  try {
    return statSync(path).size;
  } catch {
    return undefined;
  }
}

/** The Claude directory that the profile's provider gives its sessions. The database of the profile lies in its data directory. */
function claudeConfigDir({ profile, db }: SummaryHandlerDeps): string | undefined {
  const { claudeConfig, isolation } = profile.settings();
  return claudeConfigDirOf({ ok: true, claudeConfig, provider: isolation.provider }, { home: process.env['HOME'] || homedir(), profileData: dirname(databaseFile(db) ?? '') });
}

/**
 * The handlers of `session_summarize` and `session_summary_get` (0043 section 4.7). Only the user starts a run: a call
 * that is not the UI's is refused. A summary is stored in the inbox database and shown on the session's row in the tree;
 * it is never an inbox item. The counters of turns come from the `Stop` hooks of the session, so a summary turns stale
 * after the third turn or the next 50 kB of transcript.
 */
export function createSummaryHandlers(deps: SummaryHandlerDeps, options: SummaryHandlerOptions = {}): SummaryCommandHandlers {
  let disposed = false;
  const pending = new Set<{ sessionId: string; closed: boolean; controller: AbortController }>();
  const store = new SummaryStore(deps.db);
  const directories = new TranscriptDirectories(deps.db);
  const now = options.now ?? (() => new Date());
  const summarizer =
    options.summarizer ??
    new ClaudeSessionSummarizer({
      env: () => {
        const location = deps.profile.settings().claudeConfig;
        return summaryEnv(options.baseEnv ?? process.env, location.mode === 'directory' ? location.path : undefined);
      },
      now,
      turns: (sessionId) => store.counters(sessionId).turns,
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.dailyCap === undefined ? {} : { dailyCap: options.dailyCap }),
    });

  const unsubscribe = deps.sessions.subscribe((event) => {
    if (event.type === 'session.hook' && event.hookEvent === 'Stop') {
      const payload = typeof event.payload === 'object' && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
      store.recordTurn(event.sessionId, now().toISOString(), transcriptSize(payload['transcript_path']));
    } else if (event.type === 'session.closed') {
      for (const run of pending) if (run.sessionId === event.sessionId) {
        run.closed = true;
        run.controller.abort();
      }
      store.forget(event.sessionId);
    }
  });

  return {
    get: (input) => store.get(input.sessionId),
    async summarize(input, ctx): Promise<SessionSummaryView> {
      if (ctx.caller.kind !== 'ui') throw new CommandError('refused', 'Only the user starts a session summary.');
      const checkActive = (): void => {
        if (disposed || ctx.signal?.aborted) throw new CommandError('failed', 'The summary run was cancelled.');
      };
      checkActive();
      const session = deps.sessions.get(input.sessionId);
      if (session === undefined) throw new CommandError('not_found', 'The session does not exist.');
      if ([...pending].some((run) => run.sessionId === input.sessionId && run.closed)) throw new CommandError('failed', 'The previous summary run is ending. Try again.');
      const claudeDir = directories.directory(input.sessionId, () => claudeConfigDir(deps));
      const transcriptPath = claudeDir === undefined ? undefined : (locateTranscript(claudeDir, input.sessionId, session.cwd) ?? (session.forkFrom === undefined ? undefined : locateTranscript(claudeDir, session.forkFrom, session.cwd)));
      if (claudeDir === undefined || transcriptPath === undefined) throw new CommandError('not_found', 'The session has no transcript yet.');
      const run = { sessionId: input.sessionId, closed: false, controller: new AbortController() };
      pending.add(run);
      try {
        const outcome = await summarizer.summarize({ sessionId: input.sessionId, transcriptPath, transcriptRoot: join(claudeDir, 'projects'), signal: run.controller.signal });
        checkActive();
        // A session closed during the run is forgotten with its summary; a row saved now would stay for good.
        if (run.closed || deps.sessions.get(input.sessionId) === undefined) throw new CommandError('not_found', 'The session was closed while its summary ran.');
        const view = store.save(input.sessionId, outcome.summary, outcome.model, outcome.generatedAt, outcome);
        deps.events.emit({ type: 'session.summary_changed', sessionId: input.sessionId });
        return view;
      } catch (error) {
        if (error instanceof CommandError) throw error;
        if (error instanceof SummaryError) throw new CommandError(ERROR_CODES[error.code], error.message);
        // Anything else (a file system or database error) may name a path; the tree shows the app's own text.
        console.error('session summary:', error);
        throw new CommandError('failed', 'The summary run could not finish.');
      } finally {
        pending.delete(run);
      }
    },
    dispose: () => {
      disposed = true;
      unsubscribe();
      return summarizer.dispose?.();
    },
  };
}
