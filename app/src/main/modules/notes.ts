import type { AccessBroker } from '../../core/access/index';
import type { BrowserService } from '../../core/browser/index';
import type { RemovalGuards } from '../../core/commands/index';
import type { InboxService } from '../../core/inbox/index';
import type { AppMcpServer } from '../../core/mcp/index';
import { InMemoryNoteService, registerNoteCommands, resolveNotesSettings, type NoteService } from '../../core/notes/index';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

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

/** The service behind a factory: w-notes replaces the in-memory service with the SQLite one. */
export function createNoteService(deps: Pick<NotesDeps, 'tree' | 'profile'>): NoteService {
  return new InMemoryNoteService({ tree: deps.tree, settings: () => resolveNotesSettings(deps.profile.settings().notes) });
}

/**
 * Notes module (0044). Owner: w-notes, which owns this whole file. It comes last but one (section 4.14): after tree, profile,
 * inbox, access, mcp and browser. Its tables are not applied yet: the SQLite service migrates `notesMigrations` when w-notes
 * builds it, so a migration of the contracts step that is edited before then reaches no database. The note commands answer
 * `not_built` until w-notes fills them; w-notes also registers the access actions on `deps.access`, adds the removal guard to
 * `deps.removal`, ends a session's read access on its exit and writes the observation log.
 */
export function init(ctx: ModuleContext, deps: NotesDeps): ModuleHandle<NoteService> {
  const notes = createNoteService(deps);
  const unsubscribers = [notes.subscribe((event) => ctx.events.emit(event)), registerNoteCommands(ctx.commands)];
  return {
    service: notes,
    dispose: () => {
      for (const off of unsubscribers) off();
      notes.dispose();
    },
  };
}
