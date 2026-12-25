import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SessionId } from '../session/types';
import type { ToolSet } from '../commands/types';
import type { NodeId } from '../tree/types';

interface Entry {
  folderId: NodeId;
  token: string;
  hostHeaders: readonly string[];
  toolSet: ToolSet;
}

/** Rules of the app that stand above what a caller of the store asks for (0054 section 6.2). */
export interface GrantStoreOptions {
  /** The tool set the app gives this session, whatever a caller names. */
  readonly requiredToolSet?: (sessionId: SessionId) => ToolSet | undefined;
  /** True for a folder the session gets no grant in. */
  readonly folderRefused?: (sessionId: SessionId, folderId: NodeId) => boolean;
}

const digest = (token: string): Buffer => createHash('sha256').update(token).digest();
const NO_TOKEN = digest('');

/**
 * Tokens and folder scopes of Claude sessions, in memory only. `issue`, `declareToolSet` and `rescope` throw when a rule of the
 * options refuses them, before anything changes, so a grant that exists stays as it is.
 */
export class GrantStore {
  private readonly entries = new Map<SessionId, Entry>();
  /** Tool sets declared before the grant exists; every launch of the session issues a fresh grant that takes it. */
  private readonly declared = new Map<SessionId, ToolSet>();

  constructor(private readonly options: GrantStoreOptions = {}) {}

  /**
   * Issues a fresh token for the session, replacing an earlier one. Returns the token. The set the app requires for the session wins
   * over an earlier declaration.
   */
  issue(sessionId: SessionId, folderId: NodeId, hostHeaders: readonly string[] = [], toolSet?: ToolSet): string {
    const required = this.requiredSet(sessionId, toolSet);
    this.checkFolder(sessionId, folderId);
    const token = randomBytes(32).toString('hex');
    this.entries.set(sessionId, { folderId, token, hostHeaders: [...hostHeaders], toolSet: required ?? toolSet ?? this.declared.get(sessionId) ?? 'default' });
    return token;
  }

  /** The tool set the next and every later grant of the session gets; a grant that exists changes at once. */
  declareToolSet(sessionId: SessionId, toolSet: ToolSet): void {
    this.requiredSet(sessionId, toolSet);
    this.declared.set(sessionId, toolSet);
    const entry = this.entries.get(sessionId);
    if (entry) entry.toolSet = toolSet;
  }

  /** `Host` values the session's environment uses besides the loopback names; none without a grant. */
  hostHeaders(sessionId: SessionId): readonly string[] {
    return this.entries.get(sessionId)?.hostHeaders ?? [];
  }

  rescope(sessionId: SessionId, folderId: NodeId): void {
    this.checkFolder(sessionId, folderId);
    const entry = this.entries.get(sessionId);
    if (entry) entry.folderId = folderId;
  }

  revoke(sessionId: SessionId): void {
    this.entries.delete(sessionId);
    this.declared.delete(sessionId);
  }

  /** The grant of a session, or `undefined` without one. */
  get(sessionId: SessionId): { folderId: NodeId; token: string } | undefined {
    return this.entries.get(sessionId);
  }

  /** The folder of the session when the token belongs to it; otherwise `undefined`, with the same work for every failure. */
  authenticate(sessionId: SessionId, token: string | undefined): { folderId: NodeId; toolSet: ToolSet } | undefined {
    const entry = this.entries.get(sessionId);
    const matches = timingSafeEqual(entry ? digest(entry.token) : NO_TOKEN, digest(token ?? ''));
    return entry && token !== undefined && matches ? { folderId: entry.folderId, toolSet: entry.toolSet } : undefined;
  }

  /** The tool set the app requires for the session. Throws when `named` is another one. */
  private requiredSet(sessionId: SessionId, named: ToolSet | undefined): ToolSet | undefined {
    const required = this.options.requiredToolSet?.(sessionId);
    if (named === 'assistant' && required !== 'assistant') throw new Error(`session ${sessionId} cannot take the tool set assistant`);
    if (required !== undefined && named !== undefined && named !== required) {
      throw new Error(`session ${sessionId} has the tool set ${required}, not ${named}`);
    }
    return required;
  }

  private checkFolder(sessionId: SessionId, folderId: NodeId): void {
    if (this.options.folderRefused?.(sessionId, folderId) === true) throw new Error(`session ${sessionId} gets no grant in the folder ${folderId}`);
  }
}
