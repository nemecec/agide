import type { UserEdit } from './types';

/** Where the files the user saved in an agent's worktree are kept. */
export interface UserEditStore {
  add(edit: UserEdit): void;
  /** Oldest first; `since` is exclusive. */
  list(swarmId: string, agent: string, since?: string): UserEdit[];
  /** An edit that is named already keeps its first decision. */
  markMentioned(editIds: readonly string[], decisionId: string): void;
}

/** The store in memory, for the tests of the service and of the e2e backend. */
export class InMemoryUserEdits implements UserEditStore {
  private readonly rows: UserEdit[] = [];

  add(edit: UserEdit): void {
    this.rows.push({ ...edit });
  }

  list(swarmId: string, agent: string, since?: string): UserEdit[] {
    return this.rows.filter((edit) => edit.swarmId === swarmId && edit.agent === agent && (since === undefined || edit.createdAt > since)).map((edit) => ({ ...edit }));
  }

  markMentioned(editIds: readonly string[], decisionId: string): void {
    for (const [index, edit] of this.rows.entries()) if (editIds.includes(edit.id) && edit.mentionedIn === null) this.rows[index] = { ...edit, mentionedIn: decisionId };
  }
}
