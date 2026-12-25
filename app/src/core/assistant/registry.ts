import type { SessionId } from '../session/types';
import { migrate, type Database } from '../store/index';
import { SURFACE_CLAUDE_SESSION } from '../surfaces/types';
import type { NodeId, TreeService } from '../tree/types';
import { ASSISTANT_MODULE, assistantMigrations, AssistantSessionRows, type AssistantSessionRow } from './auditStore';

/**
 * Which sessions are the assistant's (0054 section 6.2). The rows of `assistant_sessions` answer for every session the
 * assistant module ever started in this profile; `current` is only the one it started in this app process.
 */
export class AssistantRegistry {
  private readonly rows: AssistantSessionRows;
  private readonly tree: Pick<TreeService, 'get'>;
  private readonly sessionIds: Set<string>;
  private currentId: SessionId | undefined;

  /** Runs the migrations of the module `assistant`. */
  constructor({ db, tree }: { readonly db: Database; readonly tree: Pick<TreeService, 'get'> }) {
    migrate(db, ASSISTANT_MODULE, assistantMigrations);
    this.rows = new AssistantSessionRows(db);
    this.sessionIds = new Set(this.rows.list().map((row) => row.sessionId.toLowerCase()));
    this.tree = tree;
  }

  /** True for every session the assistant module ever started in this profile, running or not. */
  isAssistantSession(sessionId: SessionId): boolean {
    return this.sessionIds.has(sessionId.toLowerCase());
  }

  /** True for the leaf of such a session. */
  isAssistantLeaf(nodeId: NodeId): boolean {
    const node = this.tree.get(nodeId);
    return node?.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && this.isAssistantSession(node.surfaceId);
  }

  /** The session the module started in this app process and has not cleared. */
  get current(): SessionId | undefined {
    return this.currentId;
  }

  /** The folder in the row of the current session. */
  get folderId(): NodeId | undefined {
    return this.currentId === undefined ? undefined : this.rows.get(this.currentId)?.folderId;
  }

  /** Writes the row, then makes the session the current one. The module calls it before it creates the session. */
  begin(sessionId: SessionId, folderId: NodeId): void {
    if (this.sessionIds.has(sessionId.toLowerCase())) throw new Error(`assistant session ${sessionId} already exists`);
    this.rows.insert({ sessionId, folderId, startedAt: new Date().toISOString() });
    this.sessionIds.add(sessionId.toLowerCase());
    this.currentId = sessionId;
  }

  setLeaf(sessionId: SessionId, leafId: NodeId): void {
    this.rows.setLeaf(sessionId, leafId);
  }

  /** Ends the current session; a call for another session changes nothing. The row stays. */
  clear(sessionId: SessionId): void {
    if (this.currentId === sessionId) this.currentId = undefined;
  }

  retire(sessionId: SessionId): void {
    this.rows.retire(sessionId, new Date().toISOString());
  }

  sessions(): readonly AssistantSessionRow[] {
    return this.rows.list();
  }

  /** The folders the rows name, each once: the folders to seal at the start of the app. */
  folderIds(): readonly NodeId[] {
    return [...new Set(this.rows.list().map((row) => row.folderId))];
  }
}
