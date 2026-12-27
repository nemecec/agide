import { CommandError } from '../../commands/types';
import type { AppEventBus } from '../../events/index';
import type { SessionService } from '../../session/index';
import type { Database } from '../../store/index';
import type { TreeService } from '../../tree/index';
import type { ViewTracker } from '../ViewTracker';
import type { InboxService } from '../types';
import { viewFilterSchema, type ViewCommandHandlers } from '../viewCommands';
import { BUILTIN_VIEWS, type InboxView } from '../viewTypes';

/** What the handlers of the view commands may use. The inbox module passes all of it, so w-inbox-ui fills this file and edits no module file. */
export interface ViewHandlerDeps {
  readonly db: Database;
  readonly events: AppEventBus;
  readonly inbox: InboxService;
  readonly tree: TreeService;
  readonly sessions: SessionService;
  readonly tracker: ViewTracker;
}

interface ViewRow {
  id: string;
  name: string;
  folder_id: string | null;
  filter: string;
  sort: InboxView['sort'];
  position: number;
}

const BUILTIN_IDS: ReadonlySet<string> = new Set(BUILTIN_VIEWS.map((view) => view.id));

function filterOf(text: string): InboxView['filter'] {
  try {
    const parsed = viewFilterSchema.safeParse(JSON.parse(text));
    return parsed.success ? (parsed.data as InboxView['filter']) : {};
  } catch {
    return {};
  }
}

const toView = (row: ViewRow): InboxView => ({
  id: row.id,
  name: row.name,
  folderId: row.folder_id,
  filter: filterOf(row.filter),
  sort: row.sort,
  position: row.position,
  builtin: false,
});

/**
 * The handlers of `inbox_views_list`, `inbox_view_save`, `inbox_view_delete` and `inbox_open_item` (0043 sections 4.6
 * and 4.8). The built-in views are constants and never rows. Saving and deleting announce `inbox.views_changed`;
 * opening an item announces `ui.inbox_open_item`, or, for the reminder of a permission dialog that waits in a terminal
 * (`focusLink` in its payload), `ui.focus_node` on the item's linked node.
 */
export function createViewHandlers(deps: ViewHandlerDeps): ViewCommandHandlers {
  const { db, events, inbox, tree } = deps;
  const stored = (): InboxView[] =>
    (db.prepare('SELECT id, name, folder_id, filter, sort, position FROM inbox_views ORDER BY position, name, id').all() as unknown as ViewRow[]).map(toView);

  return {
    list: () => [...BUILTIN_VIEWS, ...stored()],

    save: (input) => {
      if (BUILTIN_IDS.has(input.id)) throw new CommandError('invalid_input', `${input.id} is a built-in view and cannot be replaced`);
      if (input.folderId !== null && tree.get(input.folderId)?.kind !== 'folder') throw new CommandError('invalid_input', `no folder ${input.folderId}`);
      db.prepare(
        `INSERT INTO inbox_views (id, name, folder_id, filter, sort, position) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, folder_id = excluded.folder_id, filter = excluded.filter, sort = excluded.sort, position = excluded.position`,
      ).run(input.id, input.name, input.folderId, JSON.stringify(input.filter), input.sort, input.position);
      events.emit({ type: 'inbox.views_changed' });
      const view = stored().find((candidate) => candidate.id === input.id);
      if (view === undefined) throw new CommandError('failed', 'the view was not stored');
      return view;
    },

    remove: (input) => {
      if (BUILTIN_IDS.has(input.id)) throw new CommandError('invalid_input', `${input.id} is a built-in view and cannot be deleted`);
      const removed = db.prepare('DELETE FROM inbox_views WHERE id = ?').run(input.id);
      if (Number(removed.changes) === 0) throw new CommandError('not_found', `no view ${input.id}`);
      events.emit({ type: 'inbox.views_changed' });
      return { deleted: input.id };
    },

    openItem: (input) => {
      const item = inbox.get(input.itemId);
      if (item === undefined) throw new CommandError('not_found', `no inbox item ${input.itemId}`);
      const focusLink = typeof item.payload === 'object' && item.payload !== null && (item.payload as { focusLink?: unknown }).focusLink === true;
      if (focusLink && item.linkNodeId !== undefined && tree.get(item.linkNodeId) !== undefined) {
        events.emit({ type: 'ui.focus_node', nodeId: item.linkNodeId, userRequested: true });
        return { opened: item.id, focused: item.linkNodeId };
      }
      events.emit({ type: 'ui.inbox_open_item', itemId: item.id });
      return { opened: item.id };
    },
  };
}
