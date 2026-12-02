import { sha1Of, sha256Of } from '../fakes/fixtures';
import type { AnchorSnapshot, ChangesetRecord, ThreadMessage, ThreadRecord } from '../schemas';
import type { BlobReader, BlobRefusal, UserEditSource } from '../types';
import { reviewRef } from './context';

/** Records and fakes for the tests of threads: stores, the manager and the pure modules. */

const T = (minute: number): string => `2026-11-21T10:${String(minute).padStart(2, '0')}:00.000Z`;

export const draftMessage = (patch: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: 'tm_000000000001',
  author: 'user',
  sessionId: null,
  body: 'Why this value?',
  replyState: null,
  state: 'draft',
  sentIn: null,
  createdAt: T(1),
  ...patch,
});

export const agentReply = (patch: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: 'tm_000000000002',
  author: 'agent',
  sessionId: 'session-worker',
  body: 'Done, I named it.',
  replyState: 'done',
  state: 'received',
  sentIn: null,
  createdAt: T(2),
  ...patch,
});

export function snapshotFixture(changeset: Pick<ChangesetRecord, 'id' | 'baseCommit' | 'checkpointCommit'>, patch: Partial<AnchorSnapshot> = {}): AnchorSnapshot {
  return {
    version: 1,
    baseCommit: changeset.baseCommit,
    checkpointCommit: changeset.checkpointCommit,
    ref: reviewRef(changeset.id),
    path: 'src/a.ts',
    side: 'new',
    startLine: 2,
    endLine: 2,
    hunkHeader: '@@ -1,2 +1,2 @@',
    lines: [
      { number: 1, mark: ' ', text: 'keep', selected: false },
      { number: 2, mark: '+', text: 'new one', selected: true },
    ],
    wholeHunk: true,
    elided: 0,
    selectedSha256: sha256Of('new\nnew one'),
    ...patch,
  };
}

/** A draft line thread on the new side of the first file of the changeset, with one draft message. */
export function lineThread(changeset: ChangesetRecord, patch: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 'th_000000000001',
    scope: `${changeset.swarmId}/${changeset.agent}`,
    changesetId: changeset.id,
    anchoredIn: changeset.id,
    anchor: { level: 'line', filePath: 'src/a.ts', fileIdx: 0, side: 'new', startLine: 2, endLine: 2, hunkHash: sha256Of('hunk') },
    snapshot: snapshotFixture(changeset),
    anchorState: 'current',
    state: 'draft',
    messages: [draftMessage()],
    createdAt: T(1),
    updatedAt: T(1),
    resolvedAt: null,
    ...patch,
  };
}

/** `BlobReader` over a table of blob ids to text; a blob not in the table is missing. */
export class FakeBlobReader implements BlobReader {
  private readonly blobs = new Map<string, string>();
  private readonly refused = new Map<string, BlobRefusal>();
  readonly reads: string[] = [];

  /** The id of a blob with this text (a fake, since the in-memory fixtures do not hash their text). */
  put(text: string): string {
    const id = sha1Of(`blob:${text}`);
    this.blobs.set(id, text);
    return id;
  }

  putAt(blobId: string, text: string): void {
    this.blobs.set(blobId, text);
  }

  refuse(blobId: string, reason: BlobRefusal): void {
    this.refused.set(blobId, reason);
  }

  text(_swarmId: string, blobId: string, maxBytes: number): ReturnType<BlobReader['text']> {
    this.reads.push(blobId);
    const reason = this.refused.get(blobId);
    if (reason !== undefined) return Promise.resolve({ ok: false, reason });
    const text = this.blobs.get(blobId);
    if (text === undefined) return Promise.resolve({ ok: false, reason: 'missing' });
    const bytes = Buffer.byteLength(text);
    return Promise.resolve(bytes > maxBytes ? { ok: false, reason: 'too_large' } : { ok: true, text, bytes });
  }
}

/** `UserEditSource` over a list the test fills. */
export class FakeUserEdits implements UserEditSource {
  readonly rows: { id: string; swarmId: string; agent: string; path: string; beforeBlob: string | null; afterBlob: string; createdAt: string; mentionedIn: string | null }[] = [];

  add(swarmId: string, agent: string, path: string): string {
    const id = `ue_${String(this.rows.length + 1)}`;
    this.rows.push({ id, swarmId, agent, path, beforeBlob: null, afterBlob: sha1Of(path), createdAt: T(this.rows.length), mentionedIn: null });
    return id;
  }

  userEdits(swarmId: string, agent: string): ReturnType<UserEditSource['userEdits']> {
    return this.rows.filter((row) => row.swarmId === swarmId && row.agent === agent).map((row) => ({ ...row }));
  }

  markMentioned(editIds: readonly string[], decisionId: string): void {
    for (const row of this.rows) if (editIds.includes(row.id) && row.mentionedIn === null) row.mentionedIn = decisionId;
  }
}
