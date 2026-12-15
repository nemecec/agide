import { DEFAULT_EDITOR_SETTINGS } from '../../../core/editor/settings';
import type { UserEdit } from '../../../core/files/types';
import type { BaseStatusEntry, BaseVerdictResult } from '../../../core/review/base/types';
import type { ReviewCommandInput } from '../../../core/review/commands';
import type { Hunk, ThreadMessage, ThreadRecord } from '../../../core/review/schemas';
import { DEFAULT_REVIEW_SETTINGS } from '../../../core/review/settings';
import type { ChangesetDetail, ChangesetSummary } from '../../../core/review/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';

export interface ReviewServer {
  readonly fake: FakeApi;
  detail: ChangesetDetail;
  hunks: Hunk[];
  list: ChangesetSummary[];
  /** Other changesets by id, for `review_get` of the previous changeset. */
  others: Record<string, ChangesetDetail>;
  /** The text of a side of a file by `<changeset id>:<file>:<side>`; a side without an entry has thirty numbered lines. */
  texts: Record<string, string>;
  edits: UserEdit[];
  /** The pairs `review_base_status` lists for the swarm of the detail. */
  baseStatus: BaseStatusEntry[];
  /** What `review_base_verdict` answers. */
  baseVerdicts: BaseVerdictResult;
  /** What the preview of the send-back says it cut. */
  trimmed: string[];
  /** Commands the views sent, by id, with their inputs. */
  calls(id: string): unknown[];
}

const T = '2026-11-21T10:00:00.000Z';
const hex12 = (n: number): string => n.toString(16).padStart(12, '0');
const numbered = (): string => Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`).join('\n');

/**
 * `window.api` for the review views: the answers of `review_get`, `review_list`, `review_seen`, `review_thread`, `review_file_text`,
 * `file_user_edits`, `editor_settings`, `review_base_status` and `review_base_verdict` follow the server's state, and every other review command answers `{}` unless a responder is
 * given. A seen mark adds the hunk hash to the seen state, as the manager's mark does. The thread actions work on the threads of the
 * detail as the manager's rules do, without the checks that need the stores.
 */
export function installReviewApi(state: { detail: ChangesetDetail; hunks?: Hunk[]; list?: ChangesetSummary[] }, responders: Record<string, unknown> = {}): ReviewServer {
  const server: ReviewServer = {
    fake: undefined as never,
    detail: state.detail,
    hunks: state.hunks ?? [],
    list: state.list ?? [],
    others: {},
    texts: {},
    edits: [],
    baseStatus: [],
    baseVerdicts: [],
    trimmed: [],
    calls: (id) => server.fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input),
  };
  let counter = 0;
  const setThreads = (threads: ThreadRecord[]): void => void (server.detail = { ...server.detail, threads });
  const replace = (id: string, change: (thread: ThreadRecord) => ThreadRecord): ThreadRecord => {
    let found: ThreadRecord | undefined;
    setThreads(server.detail.threads.map((thread) => (thread.id === id ? (found = change(thread)) : thread)));
    if (found === undefined) throw new Error(`no thread ${id}`);
    return found;
  };
  const message = (body: string, patch: Partial<ThreadMessage> = {}): ThreadMessage => ({ id: `tm_${hex12(++counter)}`, author: 'user', sessionId: null, body, replyState: null, state: 'draft', sentIn: null, createdAt: T, ...patch });
  const thread = (input: Extract<ReviewCommandInput<'review_thread'>, { action: 'create' }>): ThreadRecord => {
    const { anchor } = input;
    const file = anchor.level === 'changeset' ? undefined : server.detail.files.find((candidate) => candidate.idx === anchor.file);
    const path = file?.newPath ?? file?.oldPath ?? 'src/form.ts';
    const hunk = anchor.level === 'line' ? server.hunks.find((candidate) => candidate.fileIdx === anchor.file) : undefined;
    return {
      id: `th_${hex12(++counter)}`,
      scope: `${server.detail.changeset.swarmId}/${server.detail.changeset.agent}`,
      changesetId: server.detail.changeset.id,
      anchoredIn: server.detail.changeset.id,
      anchor:
        anchor.level === 'changeset'
          ? { level: 'changeset' }
          : anchor.level === 'file'
            ? { level: 'file', filePath: path, fileIdx: anchor.file }
            : { level: 'line', filePath: path, fileIdx: anchor.file, side: anchor.side, startLine: anchor.startLine, endLine: anchor.endLine, hunkHash: hunk?.hunkHash ?? null },
      snapshot: { version: 1, context: 'none' },
      anchorState: 'current',
      state: 'draft',
      messages: [message(input.body)],
      createdAt: T,
      updatedAt: T,
      resolvedAt: null,
    };
  };
  const fake = installFakeApi({
    review_get: (input: unknown) => {
      const { changesetId, hunks, file } = input as { changesetId?: string; hunks?: boolean; file?: number };
      const own = changesetId !== undefined && changesetId !== server.detail.changeset.id ? server.others[changesetId] : undefined;
      const detail = own ?? server.detail;
      if (hunks !== true) return detail;
      return { ...detail, hunks: server.hunks.filter((hunk) => file === undefined || hunk.fileIdx === file) };
    },
    review_list: () => ({ changesets: server.list }),
    review_file_text: (input: unknown) => {
      const { changesetId, file, side } = input as { changesetId: string; file: number; side: 'old' | 'new' };
      const text = server.texts[`${changesetId}:${String(file)}:${side}`] ?? numbered();
      return { text, blobId: 'b'.repeat(40), bytes: text.length };
    },
    file_user_edits: () => server.edits,
    review_base_status: () => ({ swarmId: server.detail.changeset.swarmId, pairs: server.baseStatus }),
    review_base_verdict: () => server.baseVerdicts,
    editor_settings: () => ({ editor: DEFAULT_EDITOR_SETTINGS, review: { dwellMs: DEFAULT_REVIEW_SETTINGS.dwellMs, lineByLine: DEFAULT_REVIEW_SETTINGS.lineByLine } }),
    // The decisions answer with the changeset as main/modules/review.ts does.
    review_accept: () => ({ changeset: server.detail.changeset }),
    review_reject: () => ({ changeset: server.detail.changeset }),
    review_send_back: (input: unknown) => {
      if ((input as { preview?: boolean }).preview !== true) return { changeset: server.detail.changeset };
      const sending = server.detail.threads.filter((entry) => entry.anchorState !== 'outdated' && entry.state !== 'resolved' && entry.messages.some((candidate) => candidate.state === 'draft'));
      return { preview: { text: `Agide review of your work\n${sending.map((entry) => entry.messages.at(-1)?.body ?? '').join('\n')}`, trimmed: server.trimmed, threads: sending.length } };
    },
    review_escalate: () => ({ changeset: server.detail.changeset }),
    review_seen: (input: unknown) => {
      const { level, file, hunk } = input as { level: string; file?: number; hunk?: number };
      if (level === 'summary') server.detail = { ...server.detail, seen: { ...server.detail.seen, summary: true } };
      if (level === 'file') server.detail = { ...server.detail, seen: { ...server.detail.seen, files: server.detail.seen.files.map((entry) => (entry.idx === file ? { ...entry, seen: true, unseenHunks: 0 } : entry)) } };
      if (level === 'hunk') {
        const target = server.hunks.find((candidate) => candidate.fileIdx === file && candidate.idx === hunk);
        if (target !== undefined) {
          const hunkHashes = [...server.detail.seen.hunks, target.hunkHash];
          const files = server.detail.seen.files.map((entry) => {
            const own = server.hunks.filter((candidate) => candidate.fileIdx === entry.idx);
            const unseenHunks = own.filter((candidate) => !hunkHashes.includes(candidate.hunkHash)).length;
            return { ...entry, unseenHunks, seen: unseenHunks === 0 };
          });
          server.detail = { ...server.detail, seen: { ...server.detail.seen, hunks: hunkHashes, files } };
        }
      }
      return {};
    },
    review_thread: (raw: unknown) => {
      const input = raw as ReviewCommandInput<'review_thread'>;
      if (input.action === 'create') {
        const created = thread(input);
        setThreads([...server.detail.threads, created]);
        return created;
      }
      if (input.action === 'delete') {
        setThreads(server.detail.threads.filter((entry) => entry.id !== input.threadId));
        return { deleted: true };
      }
      return replace(input.threadId, (entry) => {
        switch (input.action) {
          case 'edit':
            return { ...entry, messages: entry.messages.map((candidate) => (candidate.id === input.messageId ? { ...candidate, body: input.body } : candidate)) };
          case 'reply':
            return { ...entry, state: 'open', messages: [...entry.messages, message(input.body)] };
          case 'delete_message':
            return { ...entry, messages: entry.messages.filter((candidate) => candidate.id !== input.messageId) };
          case 'resolve':
            return { ...entry, state: 'resolved', resolvedAt: T };
          case 'reopen':
            return { ...entry, state: 'open', resolvedAt: null };
          case 'to_file':
            return { ...entry, anchor: { level: 'file', filePath: 'filePath' in entry.anchor ? entry.anchor.filePath : '', fileIdx: 'fileIdx' in entry.anchor ? entry.anchor.fileIdx : 0 }, anchorState: 'current' };
        }
      });
    },
    ...responders,
  });
  (server as { fake: FakeApi }).fake = fake;
  return server;
}
