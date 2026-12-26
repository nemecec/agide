import { randomUUID } from 'node:crypto';
import { CommandError, type CommandContext } from '../../commands/types';
import { profilePaths } from '../../profile/paths';
import type { ImportCommandHandlers } from '../commands';
import { candidateRefusal, directoryRule, type ImportTarget } from '../directoryRule';
import { IMPORT_BATCH_MAX, type ClaudeConfigDirOf, type DirectoryRefusal, type ImportCandidate, type ImportLog, type ImportSource, type NewImportRow, type ReadClaudeLocation } from '../types';
import { discover, discoveredFolder, validSessionId, type ImportSources } from '../worker/transcript';

export function profileTarget(root: string, id: string, home: string, read: ReadClaudeLocation, directory: ClaudeConfigDirOf): ImportTarget {
  const loc = read(root, id);
  const refusesDirectory = directoryRule(root, loc.ok && (loc.provider === 'srt' || loc.provider === 'container'));
  if (!loc.ok) return { unavailable: loc.reason, refusesDirectory };
  const path = directory(loc, { home, profileData: profilePaths(root, id).data });
  return {
    refusesDirectory,
    ...(path === undefined ? {} : { folder: path }),
    ...(loc.provider === 'local' || loc.provider === 'srt' ? {} : { unavailable: 'Import is unavailable for the ' + loc.provider + ' provider.' }),
  };
}

export interface ImportHandlerDeps {
  sources: ImportSources;
  log: ImportLog;
  profileId: string;
  profiles(): readonly { id: string; name: string; colour: string }[];
  target(id: string): ImportTarget;
  loginEmail(id: string): string | undefined;
  sessionMembership(profileId: string): (id: string) => boolean;
  folderExists(id: string): boolean;
  changed(ids: readonly string[], wake: boolean): void;
  /** True for a session of the assistant, which is not imported as a fork. */
  isAssistantSession?(id: string): boolean;
}
type Commands = Pick<ImportCommandHandlers, 'import_targets' | 'import_run' | 'import_log' | 'import_log_remove' | 'import_stop'>;
type Selection = Parameters<Commands['import_run']>[0];

function refuse(code: 'invalid_id' | 'not_found' | 'folder_gone' | DirectoryRefusal | 'unavailable_target' | 'invalid_folder' | 'invalid_mode' | 'may_be_running'): never {
  throw new CommandError(code === 'not_found' ? 'not_found' : 'invalid_input', code, { reason: code });
}

function folderChoice(input: Selection, deps: ImportHandlerDeps) {
  if (input.folderId !== undefined) {
    if (input.newFolderTitle !== undefined || input.targetProfileId !== deps.profileId || !deps.folderExists(input.folderId)) refuse('invalid_folder');
    return { targetFolderId: input.folderId };
  }
  const title = (input.newFolderTitle ?? 'Imported').trim();
  if (!title) refuse('invalid_folder');
  return { folderTitle: title };
}

async function selectedRows(input: Selection, deps: ImportHandlerDeps, signal: AbortSignal) {
  if (!input.items.length || input.items.length > IMPORT_BATCH_MAX) throw new CommandError('limit_reached', 'Invalid import batch size.');
  if (input.items.some(item => !validSessionId(item.sessionId))) refuse('invalid_id');
  if (input.mode !== 'fork' && input.mode !== 'in-place') refuse('invalid_mode');
  if (input.mode === 'fork' && input.items.some(item => deps.isAssistantSession?.(item.sessionId) === true)) throw new CommandError('refused', "The assistant's transcript is not forked");
  if (!deps.profiles().some(p => p.id === input.targetProfileId)) refuse('unavailable_target');
  const target = deps.target(input.targetProfileId);
  if (!target.folder || target.unavailable) refuse('unavailable_target');
  const folder = folderChoice(input, deps);
  const bySource = new Map<string, Set<string>>();
  for (const { sourceId, sessionId } of input.items) {
    const ids = bySource.get(sourceId) ?? new Set<string>();
    const key = sessionId.toLowerCase();
    if (ids.has(key)) throw new CommandError('invalid_input', 'A session was selected twice.');
    ids.add(key);
    bySource.set(sourceId, ids);
  }
  const sources = await discover(deps.sources, signal);
  const sourcesById = new Map(sources.map(source => [source.sourceId, source]));
  const occupied = deps.sessionMembership(input.targetProfileId);
  const rows = new Map<string, NewImportRow>();
  for (const [sourceId, ids] of bySource) {
    const source = sourcesById.get(sourceId);
    if (!source) refuse('not_found');
    const largest = new Map<string, ImportCandidate>();
    for await (const candidate of deps.sources.scanner.scan(source, signal, ids)) {
      const key = candidate.sessionId.toLowerCase();
      if (ids.has(key) && candidate.sizeBytes > (largest.get(key)?.sizeBytes ?? -1)) {
        largest.set(key, candidate);
      }
    }
    for (const id of ids) {
      const candidate = largest.get(id);
      if (!candidate) refuse('not_found');
      const transcriptSource = sourcesById.get(candidate.sourceId);
      if (transcriptSource?.kind !== 'claude') refuse('not_found');
      const path = discoveredFolder(deps.sources, transcriptSource);
      if (!path) refuse('not_found');
      if (!candidate.sizeBytes) refuse('not_found');
      const refusal = candidateRefusal(deps.sources.fs, candidate, target.refusesDirectory);
      if (refusal) refuse(refusal);
      rows.set(sourceId + '/' + id, { ...makeRow(input, candidate, transcriptSource, path, occupied), ...folder });
    }
  }
  signal.throwIfAborted();
  return input.items.map(item => rows.get(item.sourceId + '/' + item.sessionId.toLowerCase())!);
}

function makeRow(input: Selection, candidate: ImportCandidate, source: ImportSource, sourceFolder: string, occupied: (id: string) => boolean): NewImportRow {
  if (candidate.maybeRunning && input.mode === 'in-place') refuse('may_be_running');
  const account = candidate.account ?? (candidate.accountFrom === 'folder' ? source.account : undefined);
  let newSessionId = candidate.sessionId;
  if (input.mode === 'fork') {
    do { newSessionId = randomUUID(); } while (occupied(newSessionId));
  }
  return {
    sourceSessionId: candidate.sessionId, sourceFolder, sourceCwd: candidate.cwd, sourceTitle: candidate.title,
    ...(account && { sourceEmail: account.email }), ...(account?.organization && { sourceOrg: account.organization }),
    mode: input.mode, targetProfile: input.targetProfileId, newSessionId,
  };
}

export function createImportHandlers(deps: ImportHandlerDeps) {
  const queuedHere = new Set<string>();
  return {
    import_targets(_input, _ctx) {
      const profiles = deps.profiles().map(({ id, name, colour }) => {
        const { unavailable } = deps.target(id);
        const loginEmail = deps.loginEmail(id);
        return { id, name, colour, own: id === deps.profileId, ...(unavailable && { unavailable }), ...(loginEmail && { loginEmail }) };
      }).sort((a, b) => Number(b.own) - Number(a.own));
      return { profiles };
    },
    async import_run(input, ctx: CommandContext) {
      try {
        const rows = await selectedRows(input, deps, ctx.signal ?? new AbortController().signal);
        const importIds = deps.log.enqueue(rows);
        for (const id of importIds) queuedHere.add(id);
        deps.changed(importIds, input.targetProfileId === deps.profileId);
        return { importIds };
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError('failed', 'The import could not be queued.');
      }
    },
    import_log({ cursor, importIds }, _ctx) {
      const folder = deps.target(deps.profileId).folder;
      const ownFolder = folder && deps.sources.fs.realpath(folder);
      if (importIds === undefined) return deps.log.list(deps.profileId, ownFolder, cursor);
      const rows = deps.log.byIds(importIds).filter(row =>
        queuedHere.has(row.importId) || row.targetProfile === deps.profileId || row.sourceFolder === ownFolder
      ).map(row => ({
        importId: row.importId, targetProfile: row.targetProfile, state: row.state,
        newSessionId: row.newSessionId, requestedAt: row.requestedAt,
        ...(row.error && { error: row.error }), ...(row.finishedAt && { finishedAt: row.finishedAt }),
      }));
      return { rows };
    },
    import_stop({ importId }, _ctx) {
      const stopped = deps.log.stop(importId);
      if (stopped) deps.changed([importId], false);
      return { stopped };
    },
    import_log_remove({ importIds }, _ctx) {
      const removed = deps.log.remove(importIds);
      if (removed) deps.changed(importIds, false);
      return { removed };
    },
  } satisfies Commands;
}
