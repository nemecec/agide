import type { ChangesetDetail, ChangesetSummary } from '../../../core/review/types';
import type { Hunk, ThreadRecord } from '../../../core/review/schemas';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';

export interface ReviewServer {
  readonly fake: FakeApi;
  detail: ChangesetDetail;
  hunks: Hunk[];
  list: ChangesetSummary[];
  /** Commands the views sent, by id, with their inputs. */
  calls(id: string): unknown[];
}

/**
 * `window.api` for the review views: the answers of `review_get`, `review_list`, `review_seen` and
 * `review_thread` follow the server's state, and every other review command answers `{}` unless a responder is
 * given. A seen mark adds the hunk hash to the seen state, as the manager's mark does.
 */
export function installReviewApi(state: { detail: ChangesetDetail; hunks?: Hunk[]; list?: ChangesetSummary[] }, responders: Record<string, unknown> = {}): ReviewServer {
  const server: ReviewServer = {
    fake: undefined as never,
    detail: state.detail,
    hunks: state.hunks ?? [],
    list: state.list ?? [],
    calls: (id) => server.fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input),
  };
  let draftNo = 0;
  const fake = installFakeApi({
    review_get: (input: unknown) => {
      const { hunks, file } = input as { hunks?: boolean; file?: number };
      if (hunks !== true) return server.detail;
      return { ...server.detail, hunks: server.hunks.filter((hunk) => file === undefined || hunk.fileIdx === file) };
    },
    review_list: () => ({ changesets: server.list }),
    // The decisions answer with the changeset as main/modules/review.ts does.
    review_accept: () => ({ changeset: server.detail.changeset }),
    review_reject: () => ({ changeset: server.detail.changeset }),
    review_send_back: () => ({ changeset: server.detail.changeset }),
    review_escalate: () => ({ changeset: server.detail.changeset }),
    review_seen: (input: unknown) => {
      const { level, file, hunk } = input as { level: string; file?: number; hunk?: number };
      if (level === 'summary') server.detail = { ...server.detail, seen: { ...server.detail.seen, summary: true } };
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
    review_thread: (input: unknown) => {
      const body = input as { action: string; threadId?: string; anchor?: { file?: number; side?: 'new' | 'old'; startLine?: number }; body?: string };
      if (body.action === 'delete') {
        server.detail = { ...server.detail, threads: server.detail.threads.filter((thread) => thread.id !== body.threadId) };
        return { deleted: true };
      }
      const hunk = server.hunks.find((candidate) => candidate.fileIdx === body.anchor?.file);
      const created = `draft${++draftNo}`;
      const thread: ThreadRecord = {
        id: created,
        scope: `${server.detail.changeset.swarmId}/${server.detail.changeset.agent}`,
        changesetId: server.detail.changeset.id,
        anchoredIn: server.detail.changeset.id,
        anchor: {
          level: 'line',
          filePath: server.detail.files.find((file) => file.idx === body.anchor?.file)?.newPath ?? 'src/a.ts',
          fileIdx: body.anchor?.file ?? 0,
          side: body.anchor?.side ?? 'new',
          startLine: body.anchor?.startLine ?? 1,
          endLine: body.anchor?.startLine ?? 1,
          hunkHash: hunk?.hunkHash ?? null,
        },
        snapshot: { version: 1, context: 'none' },
        anchorState: 'current',
        state: 'draft',
        messages: [{ id: 'tm_000000000001', author: 'user', sessionId: null, body: body.body ?? '', replyState: null, state: 'draft', sentIn: null, createdAt: '2026-11-21T10:00:00.000Z' }],
        createdAt: '2026-11-21T10:00:00.000Z',
        updatedAt: '2026-11-21T10:00:00.000Z',
        resolvedAt: null,
      };
      server.detail = { ...server.detail, threads: [...server.detail.threads, thread] };
      return thread;
    },
    ...responders,
  });
  (server as { fake: FakeApi }).fake = fake;
  return server;
}
