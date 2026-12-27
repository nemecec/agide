import { disposeAll } from '../disposeAll';
import { every } from '../../core/profile/safeTimer';
import { join } from 'node:path';
import type { AccessBroker } from '../../core/access/index';
import type { BrowserService } from '../../core/browser/index';
import type { RemovalGuards } from '../../core/commands/index';
import type { InboxService } from '../../core/inbox/index';
import type { AppMcpServer } from '../../core/mcp/index';
import { createNoteHandlers } from '../../core/notes/createNoteHandlers';
import { extractNoteFacts } from '../../core/notes/mdastFacts';
import { NodeNoteFiles } from '../../core/notes/NodeNoteFiles';
import { registerNoteAccess, type NoteLog } from '../../core/notes/noteAccess';
import { NoteFileWatcher } from '../../core/notes/NoteFileWatcher';
import { registerNoteCommands, resolveNotesSettings, type NoteService } from '../../core/notes/index';
import { SqliteNoteService } from '../../core/notes/SqliteNoteService';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import { layoutOf } from './refusedRootsLayout';

export interface NotesDeps {
  readonly tree: TreeService;
  readonly profile: ProfileService;
  readonly inbox: InboxService;
  /** The broker the access actions `note.read`, `note.change` and `note.remove` are registered on. */
  readonly access: AccessBroker;
  readonly mcp: AppMcpServer;
  /** The observation log writer: `browser.observation.record` with the origin `app:notes`. */
  readonly browser: BrowserService;
  readonly sessions: SessionService;
  /** The guard of `ui_remove_node` for subtrees that hold notes goes here (0044 section 4.4). */
  readonly removal: RemovalGuards;
}

const PRUNE_EVERY_MS = 24 * 3_600_000;

/** The SQLite service over the app database, with files on the real file system and the refused places of the running profile. */
export function createNoteService(ctx: ModuleContext, deps: Pick<NotesDeps, 'tree' | 'profile'>): SqliteNoteService {
  return new SqliteNoteService({
    db: ctx.db,
    tree: deps.tree,
    settings: () => resolveNotesSettings(deps.profile.settings().notes),
    files: new NodeNoteFiles({ layout: layoutOf(ctx, deps.profile) }),
    extract: extractNoteFacts,
  });
}

/**
 * Notes module (0044). It comes after tree, profile, inbox, access, mcp and browser (section 4.14). It applies the migrations
 * of `notesMigrations` through the service, registers the note commands with their handlers, the access actions `note.read`,
 * `note.change` and `note.remove` on the broker, and the removal guard of `ui_remove_node`; it writes the observation log with
 * the origin `app:notes`, ends a session's read access when the session ends, follows the files of file notes in their parent
 * directories, and removes expired recovery copies and old revisions at start and daily. Dispose runs in reverse: the watcher
 * closes before the service.
 */
export function init(ctx: ModuleContext, deps: NotesDeps): ModuleHandle<NoteService> {
  const notes = createNoteService(ctx, deps);
  notes.prune();
  const log: NoteLog = (entry) => {
    try {
      deps.browser.observation.record({ ...entry, origin: 'app:notes' });
    } catch (error) {
      console.error('the observation log refused a note entry', error);
    }
  };
  const access = registerNoteAccess({ broker: deps.access, notes, tree: deps.tree, inbox: deps.inbox, log });
  const removalOff = deps.removal.add(access.removalGuard);
  const handlers = createNoteHandlers({
    notes,
    tree: deps.tree,
    inbox: deps.inbox,
    commands: ctx.commands,
    access,
    broker: deps.access,
    log,
    dialogs: () => ctx.desktop,
    notesDir: join(ctx.dataDir, 'notes'),
  });
  const watcher = new NoteFileWatcher({ source: notes, onError: (error) => console.error('a file note could not be checked', error) });
  watcher.start();
  void watcher.checkAll();
  const checkAll = (): void => void watcher.checkAll();
  const pruneTimer = every(PRUNE_EVERY_MS, () => { notes.prune(); }, error => console.error('note pruning', error));
  pruneTimer.unref();
  const unsubscribers = [
    notes.subscribe((event) => ctx.events.emit(event)),
    deps.sessions.subscribe((event) => {
      if (event.type === 'session.exited') notes.endSession(event.session.id);
      else if (event.type === 'session.closed') notes.endSession(event.sessionId);
    }),
    registerNoteCommands(ctx.commands, handlers),
    ...[ctx.desktop?.onFocus?.(checkAll), ctx.desktop?.onResume?.(checkAll)].filter((off): off is () => void => off !== undefined),
  ];
  return {
    service: notes,
    dispose: () => disposeAll([
      { dispose: () => notes.dispose() },
      { name: 'note writes', timeoutMs: 3_000, dispose: () => notes.drain() },
      { dispose: () => access.dispose() },
      { dispose: removalOff },
      ...[...unsubscribers].reverse().map(dispose => ({ dispose })),
      { dispose: () => watcher.dispose() },
      { dispose: () => clearInterval(pruneTimer) },
    ]),
  };
}
