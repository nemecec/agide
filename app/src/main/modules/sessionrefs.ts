import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { AccessBroker } from '../../core/access/types';
import { asRecord, str } from '../../core/agents/normalise/payload';
import { nodeClaudeFs } from '../../core/claudefs';
import { realForms } from '../../core/isolation/hostLaunch';
import { claudeConfigDirOf, type ProfileService } from '../../core/profile';
import { validId } from '../../core/session/adoption';
import { projectFolderOf, type LaunchContributors, type SessionRecord, type SessionService } from '../../core/session';
import { parseRef, scanTranscriptForRefs, SqliteSessionRefsStore } from '../../core/sessionrefs';
import { createLabelAccessHandler } from '../../core/sessionrefs/labelAccess';
import { SessionRefsTailer, type RefScanContext } from '../../core/sessionrefs/tailer';
import { needsBackfill } from '../../core/sessionrefs/needsBackfill';
import { nextScanTurn } from '../../core/sessionrefs/tailerTurns';
import { selectTranscript } from '../../core/sessionrefs/selectTranscript';
import { inspectTranscript } from '../../core/sessionrefs/tailerFiles';
import { drainOnQuit } from '../../core/sessionrefs/quitScan';
import { databaseFile } from '../../core/store';
import type { QuitScan } from '../../core/sessionrefs/quitScan';
import type { TreeService } from '../../core/tree/types';
import type { ModuleContext } from '../context';
import { createSessionLabelHandlers } from './sessionLabels';

interface SessionRefsDeps {
  tree: TreeService;
  profile: ProfileService;
  sessions: SessionService;
  /** The access broker that takes the proposals of `session_label_add`; without it only a reference that the user typed is labelled. */
  access?: AccessBroker;
  launch?: LaunchContributors;
  startedByTask(id: string): boolean;
  every?(tick: () => void): () => void;
  nextTurn?(): Promise<void>;
}

function every(tick: () => void): () => void {
  const timer = setInterval(tick, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

interface LaunchRoot {
  root: string | undefined;
  fallback: string | undefined;
  task?: boolean;
  hint?: string | undefined;
}

function sameRoot(root: string, reported: string): boolean {
  let resolved = nodeClaudeFs.realpath(reported);
  while (!resolved && basename(reported) === basename(root) && root !== dirname(root)) {
    reported = dirname(reported);
    root = dirname(root);
    resolved = nodeClaudeFs.realpath(reported);
  }
  if (!resolved) return false;
  if (resolved === root) return true;
  try {
    const expected = statSync(root, { bigint: true });
    const actual = statSync(resolved, { bigint: true });
    return expected.isDirectory() && actual.isDirectory() && expected.dev === actual.dev && expected.ino === actual.ino;
  } catch { return false; }
}

export function transcriptCandidate(root: string, path: string, id: string): string | undefined {
  const project = dirname(path);
  if (!validId(id) || !isAbsolute(path) || path !== join(project, id + '.jsonl')) return;
  const projects = dirname(project);
  if (basename(projects) !== 'projects' || !sameRoot(root, dirname(projects))) return;
  return join(root, 'projects', basename(project), id + '.jsonl');
}

function transcriptOf(root: string, cwd: string, id: string): string {
  return join(root, 'projects', projectFolderOf(cwd), id + '.jsonl');
}

export function init(ctx: ModuleContext, deps: SessionRefsDeps) {
  const { sessions, profile } = deps;
  const store = new SqliteSessionRefsStore(ctx.db, sessionId => ctx.events.emit({ type: 'sessionrefs.changed', sessionId }));
  const database = databaseFile(ctx.db);
  const launches = new Map<string, LaunchRoot>();
  const stamps = new Map<string, { path: string; stamp: string }>();
  const projectKeys = (): readonly string[] => profile.settings().sessionrefs?.jiraProjectKeys ?? [];
  let settings = profile.settings();
  const beginTick = () => { settings = profile.settings(); };

  const configDirOf = ({ claudeConfig, isolation }: ReturnType<ProfileService['settings']>) =>
    claudeConfigDirOf({ ok: true, claudeConfig, provider: isolation.provider }, { home: homedir(), profileData: ctx.dataDir });

  const rootOf = (config: string | undefined) => config && realForms(config)[0];

  function prepareLaunch(session: SessionRecord, config: string | undefined) {
    const root = rootOf(config);
    const cwd = nodeClaudeFs.realpath(session.cwd);
    const fallback = root && cwd && validId(session.id) ? transcriptOf(root, cwd, session.id) : undefined;
    const launch = { root, fallback, task: deps.startedByTask(session.id) };
    return () => {
      launches.set(session.id, launch);
      stamps.delete(session.id);
    };
  }

  const unregister = deps.launch?.register({ id: 'sessionrefs', contribute: ({ session, transcriptConfigDir }) => ({
    onStarted: prepareLaunch(session, transcriptConfigDir),
  }) });

  function rememberCurrent(session: SessionRecord) {
    const retain = prepareLaunch(session, configDirOf(profile.settings()));
    retain();
  }

  // Session services without a process launcher publish their launch through session events.
  if (!deps.launch) for (const session of sessions.list()) {
    if (session.status !== 'exited') rememberCurrent(session);
  }
  const offTask = ctx.events.on('tasks.started', ({ record }) => {
    const launch = launches.get(record.sessionId);
    if (launch) launch.task = deps.startedByTask(record.sessionId);
  });
  function forgetLaunch(id: string) {
    launches.delete(id);
    stamps.delete(id);
  }

  const finalScans = new Map<string, QuitScan>();
  let stopping: Promise<void> | undefined;
  const unsubscribe = sessions.subscribe(event => {
    if (event.type === 'session.closed') {
      forgetLaunch(event.sessionId);
      finalScans.delete(event.sessionId);
      if (stopping) store.deleteSession(event.sessionId);
    } else if (event.type === 'session.hook') {
      const launch = launches.get(event.sessionId);
      const payload = asRecord(event.payload);
      const path = str(payload?.['transcript_path']);
      const id = payload?.['session_id'];
      if (launch?.root && path && (id === undefined || id === event.sessionId)) {
        const root = launch.root;
        const candidate = transcriptCandidate(root, path, event.sessionId);
        const { hint } = selectTranscript(candidate, undefined, file => inspectTranscript(file, root));
        if (hint !== undefined || candidate === launch.hint) launch.hint = hint;
        if (stopping) {
          const session = sessions.get(event.sessionId);
          if (session) rememberFinal(session);
        }
      }
    } else if (event.type === 'session.exited') {
      if (!stopping) beginTick();
      rememberFinal(event.session);
    } else if (!deps.launch && ((event.type === 'session.created' && event.session.status !== 'exited') ||
        (event.type === 'session.status_changed' && event.session.status === 'starting'))) rememberCurrent(event.session);
  });

  function currentPath(session: SessionRecord) {
    const launch = launches.get(session.id);
    if (!launch?.root) return;
    const root = launch.root;
    const choice = selectTranscript(launch.hint, launch.fallback, file => inspectTranscript(file, root));
    launch.hint = choice.hint;
    return choice.selected;
  }

  function pathOf(session: SessionRecord, pending: boolean) {
    const selected = currentPath(session);
    if (!selected) return;
    const { file, stamp } = selected;
    const previous = stamps.get(session.id);
    if (!pending && previous?.path === file && previous.stamp === stamp) return;
    stamps.set(session.id, { path: file, stamp });
    return file;
  }

  const contextOf = (id: string) => ({
    anchor: launches.get(id)?.root, startedByTask: deps.startedByTask(id), jiraProjectKeys: settings.sessionrefs?.jiraProjectKeys ?? [],
  });
  const tailer = new SessionRefsTailer({
    sessions, pathOf, beginTick, ...(deps.nextTurn && { nextTurn: deps.nextTurn }), every: deps.every ?? every, contextOf,
    scan: async (sessionId, path, context, signal, pause) => {
      try {
        const session = sessions.get(sessionId);
        if (!session || !context.anchor) return { status: 'aborted' };
        if (context.importCopy && store.hasScanned(sessionId)) return { status: 'ok' };
        const result = await scanTranscriptForRefs({
          sessionId, path, store, signal, anchor: context.anchor, taskStart: context.startedByTask, projectKeys: context.jiraProjectKeys, yield: pause,
          firstSeenAt: session.createdAt,
        });
        if (result.status !== 'ok' && result.status !== 'capacity') stamps.delete(sessionId);
        return result;
      } catch (error) {
        stamps.delete(sessionId);
        throw error;
      }
    },
    deleteSession: id => store.deleteSession(id), exitQueued: forgetLaunch,
    exitFinished: id => { if (!stopping) finalScans.delete(id); },
  });

  const labelHandlers = createSessionLabelHandlers(store, deps.tree, sessions, {
    ...(deps.access && { access: deps.access }),
    catchUp: id => { beginTick(); return tailer.catchUp(id); },
  });
  const unregisterLabelAction = deps.access?.register(createLabelAccessHandler({ store, sessions }));

  async function scanTranscript(id: string, path: string, context: RefScanContext & { anchor: string }): Promise<void> {
    const session = sessions.get(id);
    if (!session || store.hasScanned(id)) return;
    const file = transcriptCandidate(context.anchor, path, id) ?? (session.forkFrom && transcriptCandidate(context.anchor, path, session.forkFrom));
    if (!file || typeof inspectTranscript(file, context.anchor) !== 'object') throw new Error('Invalid session transcript.');
    const result = await tailer.scanTranscript(id, file, { ...context, importCopy: true });
    if (result && result.status !== 'ok' && result.status !== 'aborted') throw new Error('Session transcript scan failed.');
  }

  const pause = deps.nextTurn ?? nextScanTurn;
  const scanFailed = () => console.warn('Session reference scan failed.');

  const exitedWithId = (session: SessionRecord | undefined): session is SessionRecord => session?.status === 'exited' && validId(session.id);
  const backfillCandidate = (session: SessionRecord | undefined): session is SessionRecord => exitedWithId(session) && !tailer.scanning(session.id);

  async function backfillOne(session: SessionRecord, root: string, jiraProjectKeys: readonly string[]) {
    const file = transcriptOf(root, nodeClaudeFs.realpath(session.cwd) ?? session.cwd, session.id);
    const found = inspectTranscript(file, root);
    if (typeof found !== 'object' || !needsBackfill(store.offsetOf(session.id), file, found.size)) return;
    await tailer.scanTranscript(session.id, file, { anchor: root, startedByTask: deps.startedByTask(session.id), jiraProjectKeys });
  }

  async function backfill() {
    // The first turn lets init and the modules built after it finish before the pass reads anything.
    await pause();
    const current = profile.settings();
    const root = rootOf(configDirOf(current));
    if (!root) return;
    const jiraProjectKeys = current.sessionrefs?.jiraProjectKeys ?? [];
    const queue = sessions.list().filter(exitedWithId)
      .sort((a, b) => a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0);
    for (const listed of queue) {
      if (stopping) return;
      const session = sessions.get(listed.id);
      if (backfillCandidate(session)) await backfillOne(session, root, jiraProjectKeys).catch(scanFailed);
      await pause();
    }
  }

  function addTaskStartLabel(id: string, ref: string, relation: 'review' | 'mentioned') {
    const parsed = parseRef(ref);
    if (!parsed || !sessions.get(id)) return;
    return store.upsert(id, [{ refKind: parsed.kind, refKey: parsed.key, relation, addedBy: 'scan',
      inUserMessage: false, suppressed: false, firstSeenAt: new Date().toISOString() }], 'task-start');
  }

  function rememberFinal(session: SessionRecord) {
    const launch = launches.get(session.id);
    if (!launch?.root || (!launch.hint && !launch.fallback)) {
      finalScans.delete(session.id);
      return;
    }
    finalScans.set(session.id, { sessionId: session.id, path: launch.fallback, hint: launch.hint, anchor: launch.root,
      firstSeenAt: session.createdAt, taskStart: launch.task ?? false });
  }

  function stopPolling() {
    if (!stopping) {
      beginTick();
      for (const session of sessions.list()) {
        if (session.status !== 'exited' && launches.has(session.id)) rememberFinal(session);
      }
      stopping = tailer.dispose();
    }
    return stopping;
  }

  let closing: Promise<void> | undefined;
  function dispose() {
    return closing ??= stopPolling().then(async () => {
      unregisterLabelAction?.();
      unregister?.();
      unsubscribe();
      offTask();
      const keys = settings.sessionrefs?.jiraProjectKeys ?? [];
      const scans = Array.from(finalScans.values(), scan => ({ ...scan, projectKeys: keys }));
      await drainOnQuit(database, store, scans);
      finalScans.clear();
      launches.clear();
    });
  }
  const pass = backfill().catch(scanFailed);
  const idle = async () => {
    await pass;
    await tailer.idle();
  };
  return { service: { store, labelHandlers, scanTranscript, projectKeys, addTaskStartLabel, idle }, stopPolling, dispose };
}
