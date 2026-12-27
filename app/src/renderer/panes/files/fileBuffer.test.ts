import { describe, expect, it, vi } from 'vitest';
import * as endings from '../../../core/editor/lineEndings';
import type { FileText } from '../../../core/files/types';
import { bannersOf, dirtyOf, initialSession, readOnlyOf, reduceSession, type FileAction, type FileSession } from './fileBuffer';

const file = (extra: Partial<FileText> = {}): FileText => ({
  path: 'src/a.ts',
  text: 'one\n',
  sha256: 'a'.repeat(64),
  blobId: 'b'.repeat(40),
  size: 4,
  mtimeMs: 1,
  language: 'typescript',
  writable: true,
  notices: [],
  ...extra,
});

const run = (actions: FileAction[], from: FileSession = initialSession): FileSession => actions.reduce(reduceSession, from);
const loaded = (extra: Partial<FileText> = {}): FileSession => run([{ type: 'loaded', file: file(extra) }]);

describe('a file session', () => {
  it('starts idle, loads, and shows the disk text in the buffer with the loaded hash as the base of the next save', () => {
    expect(initialSession.status, 'nothing open').toBe('idle');
    expect(reduceSession(initialSession, { type: 'load' }).status, 'loading').toBe('loading');
    const session = loaded();
    expect({ status: session.status, buffer: session.buffer, base: session.base, dirty: dirtyOf(session) }, 'ready and clean').toEqual({ status: 'ready', buffer: 'one\n', base: 'a'.repeat(64), dirty: false });
  });

  it('is dirty while the buffer differs from the disk text and clean again when the text returns', () => {
    let session = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'two\n' }]);
    expect(dirtyOf(session), 'edited').toBe(true);
    session = reduceSession(session, { type: 'edit', text: 'one\n' });
    expect(dirtyOf(session), 'typed back to the disk text').toBe(false);
  });

  it('records a save as the new disk text with the new hash, and keeps what was typed while the save ran', () => {
    const session = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'two\n' }, { type: 'saving' }, { type: 'edit', text: 'two\nthree\n' }, { type: 'saved', text: 'two\n', sha256: 'c'.repeat(64), blobId: 'd'.repeat(40) }]);
    expect({ saving: session.saving, base: session.base, disk: session.file?.text, buffer: session.buffer, dirty: dirtyOf(session) }, 'saved text is the baseline, later typing is still unsaved').toEqual({
      saving: false,
      base: 'c'.repeat(64),
      disk: 'two\n',
      buffer: 'two\nthree\n',
      dirty: true,
    });
  });

  it('turns a hash conflict on save into the conflict state with the buffer untouched', () => {
    const session = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }, { type: 'saving' }, { type: 'save_conflict', sha256: 'f'.repeat(64) }]);
    expect({ conflict: session.conflict, saving: session.saving, buffer: session.buffer }, 'the buffer is kept for Reload, Keep mine or Compare').toEqual({ conflict: true, saving: false, buffer: 'mine\n' });
  });

  it('reloads a clean buffer from a change on disk, and says nothing when the disk text is the one it has', () => {
    const base = loaded();
    expect(reduceSession(base, { type: 'disk', file: file() }), 'the same hash keeps the text').toEqual(base);
    const changed = reduceSession(base, { type: 'disk', file: file({ text: 'other\n', sha256: 'e'.repeat(64) }) });
    expect({ buffer: changed.buffer, base: changed.base, conflict: changed.conflict }, 'a clean buffer follows the disk').toEqual({ buffer: 'other\n', base: 'e'.repeat(64), conflict: false });
  });

  it('keeps a dirty buffer on a change on disk and shows the conflict with the disk text for Compare', () => {
    const dirty = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }]);
    const session = reduceSession(dirty, { type: 'disk', file: file({ text: 'other\n', sha256: 'e'.repeat(64) }) });
    expect({ buffer: session.buffer, conflict: session.conflict, disk: session.disk?.text, base: session.base }, 'the buffer wins on screen, the base stays until the user chooses').toEqual({
      buffer: 'mine\n',
      conflict: true,
      disk: 'other\n',
      base: 'a'.repeat(64),
    });
  });

  it('lets Keep mine adopt the disk hash as the base so the next save replaces the other writer', () => {
    const conflict = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }, { type: 'disk', file: file({ text: 'other\n', sha256: 'e'.repeat(64) }) }]);
    const kept = reduceSession(conflict, { type: 'keep_mine' });
    expect({ conflict: kept.conflict, base: kept.base, buffer: kept.buffer, dirty: dirtyOf(kept) }, 'conflict cleared, still unsaved').toEqual({ conflict: false, base: 'e'.repeat(64), buffer: 'mine\n', dirty: true });
  });

  it('keeps the disk text a save conflict carries for Compare, and lets Keep mine adopt its hash', () => {
    const conflict = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }, { type: 'saving' }, { type: 'save_conflict', sha256: 'e'.repeat(64), disk: file({ text: 'other\n', sha256: 'e'.repeat(64) }) }]);
    expect({ conflict: conflict.conflict, saving: conflict.saving, disk: conflict.disk?.text, base: conflict.base }, 'conflict with the disk text, the base unchanged until the user chooses').toEqual({ conflict: true, saving: false, disk: 'other\n', base: 'a'.repeat(64) });
    const kept = reduceSession(conflict, { type: 'keep_mine' });
    expect({ conflict: kept.conflict, base: kept.base, buffer: kept.buffer }, 'Keep mine takes the disk hash').toEqual({ conflict: false, base: 'e'.repeat(64), buffer: 'mine\n' });
  });

  it('lets Keep mine adopt the hash of a save conflict whose disk text could not be read', () => {
    const kept = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }, { type: 'save_conflict', sha256: 'e'.repeat(64) }, { type: 'keep_mine' }]);
    expect({ conflict: kept.conflict, base: kept.base, buffer: kept.buffer, diskSha256: kept.diskSha256 }, 'the base is the hash the conflict answer carried').toEqual({ conflict: false, base: 'e'.repeat(64), buffer: 'mine\n', diskSha256: undefined });
  });

  it('treats a save conflict whose disk text equals the buffer as no conflict', () => {
    const session = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'other\n' }, { type: 'save_conflict', sha256: 'e'.repeat(64), disk: file({ text: 'other\n', sha256: 'e'.repeat(64) }) }]);
    expect({ conflict: session.conflict, dirty: dirtyOf(session), base: session.base }, 'the buffer already is the disk text').toEqual({ conflict: false, dirty: false, base: 'e'.repeat(64) });
  });

  it('discards the edits back to the disk text', () => {
    const session = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }, { type: 'discard' }]);
    expect({ buffer: session.buffer, dirty: dirtyOf(session) }, 'back to the file').toEqual({ buffer: 'one\n', dirty: false });
  });

  it('separates a refusal, which gets a metadata view, from a failure', () => {
    expect(run([{ type: 'failed', code: 'refused', message: 'the file is not text', reason: 'binary' }]), 'a refusal keeps its reason').toMatchObject({ status: 'refused', reason: 'binary', message: 'the file is not text' });
    expect(run([{ type: 'failed', code: 'not_found', message: 'nothing is at that path' }]), 'a missing file is a failure').toMatchObject({ status: 'failed', message: 'nothing is at that path' });
  });

  it('keeps the edits and shows the reason when a save is refused, and learns that the agent works', () => {
    const session = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'mine\n' }, { type: 'saving' }, { type: 'save_failed', message: 'the agent is working', reason: 'agent_working' }]);
    expect({ saving: session.saving, buffer: session.buffer, readOnly: readOnlyOf(session), message: session.message }, 'refused in main: read-only now, edits kept').toEqual({
      saving: false,
      buffer: 'mine\n',
      readOnly: 'agent_working',
      message: 'the agent is working',
    });
  });
});

describe('the read-only state and the banners', () => {
  it('follows the root state of the worktree: read-only with the reason when the agent starts, writable when it stops', () => {
    let session = loaded();
    expect(readOnlyOf(session), 'writable at the start').toBeUndefined();
    session = reduceSession(session, { type: 'root_state', writable: false, reason: 'agent_working' });
    expect(readOnlyOf(session), 'the agent started').toBe('agent_working');
    session = reduceSession(session, { type: 'root_state', writable: true });
    expect(readOnlyOf(session), 'the agent stopped').toBeUndefined();
  });

  it('opens read-only for an agent that works and becomes writable when the root state says it stopped', () => {
    let session = loaded({ writable: false, readOnlyReason: 'agent_working' });
    expect(readOnlyOf(session), 'opened while the agent worked').toBe('agent_working');
    session = reduceSession(session, { type: 'root_state', writable: true });
    expect(readOnlyOf(session), 'the agent stopped').toBeUndefined();
  });

  it('keeps the other reasons for read-only whatever the root state says', () => {
    let session = loaded({ writable: false, readOnlyReason: 'mount_read_only' });
    session = reduceSession(session, { type: 'root_state', writable: true });
    expect(readOnlyOf(session), 'a read-only mount stays read-only').toBe('mount_read_only');
  });

  it('shows a read-only banner for a clean buffer and the agent-working banner with Copy and Discard for a dirty one', () => {
    const working = { type: 'root_state', writable: false, reason: 'agent_working' } as const;
    expect(bannersOf(run([working], loaded())), 'clean: the file is read-only').toEqual([{ kind: 'read_only', reason: 'agent_working' }]);
    expect(bannersOf(run([{ type: 'edit', text: 'mine\n' }, working], loaded())), 'dirty: the edits stay in the editor').toEqual([{ kind: 'agent_working' }]);
  });

  it('shows the conflict banner and the notices of the file in order', () => {
    const session = run([{ type: 'save_conflict', sha256: 'f'.repeat(64) }], loaded({ notices: ['hard_link', 'crlf', 'no_final_newline'], writable: false, readOnlyReason: 'hard_link' }));
    expect(bannersOf(session), 'the read-only reason, the conflict, then one banner per notice').toEqual([
      { kind: 'read_only', reason: 'hard_link' },
      { kind: 'conflict' },
      { kind: 'notice', notice: 'hard_link' },
      { kind: 'notice', notice: 'crlf' },
      { kind: 'notice', notice: 'no_final_newline' },
    ]);
  });

  it('is read-only while the text has mixed line ends, which the editor would rewrite', () => {
    const mixed = 'one\r\ntwo\n';
    expect(readOnlyOf(loaded({ text: mixed })), 'a file with both').toBe('mixed_line_endings');
    expect(bannersOf(loaded({ text: mixed })), 'and the banner says why').toEqual([{ kind: 'read_only', reason: 'mixed_line_endings' }]);
    for (const text of ['one\r\ntwo\r\n', 'one\ntwo', '\uFEFFone\r\n', '']) expect(readOnlyOf(loaded({ text })), `the editor keeps ${JSON.stringify(text)}`).toBeUndefined();
    expect(readOnlyOf(loaded({ text: mixed, writable: false, readOnlyReason: 'mount_read_only' })), 'a reason of the file comes first').toBe('mount_read_only');
    const started = loaded({ text: mixed, writable: false, readOnlyReason: 'agent_working' });
    expect(readOnlyOf(started), 'the agent comes first').toBe('agent_working');
    expect(readOnlyOf(run([{ type: 'root_state', writable: true }], started)), 'and the line ends stay after it stops').toBe('mixed_line_endings');
  });

  it('lets the user keep an own text over a file that got mixed line ends meanwhile', () => {
    const session = run([{ type: 'edit', text: 'mine\n' }, { type: 'disk', file: file({ text: 'one\r\ntwo\n', sha256: 'd'.repeat(64) }) }, { type: 'keep_mine' }], loaded());
    expect([readOnlyOf(session), dirtyOf(session), session.buffer], 'the text can be saved').toEqual([undefined, true, 'mine\n']);
  });

  it('looks for line ends only in the text of the disk, so typing in a large file costs no look', () => {
    const look = vi.spyOn(endings, 'lineEndingOf');
    try {
      readOnlyOf(run([{ type: 'edit', text: 'draft' }], loaded()));
      expect(look.mock.calls, 'no look at a changed text').toEqual([]);
      readOnlyOf(loaded({ text: 'disk' }));
      expect(look.mock.calls, 'a look at the text of the disk').toEqual([['disk']]);
    } finally {
      look.mockRestore();
    }
  });

  it('shows no banner before a file is loaded', () => {
    expect(bannersOf(initialSession), 'nothing to say').toEqual([]);
  });
});

it('clears a failed write message when a later save succeeds', () => {
  const result = run([{ type: 'save_failed', message: 'disk full' }, { type: 'saved', text: 'saved', sha256: 'v2', blobId: 'blob' }], loaded());
  expect(result.message, 'a successful write clears its failure message').toBeUndefined();
});

it('keeps the draft and its error when a read fails', () => {
  const draft = reduceSession(loaded(), { type: 'edit', text: 'draft' });
  const failed = reduceSession(draft, { type: 'failed', code: 'failed', message: 'Cannot read' });
  expect(failed, 'the draft remains visible beside the error').toMatchObject({ status: 'ready', buffer: 'draft', message: 'Cannot read' });
  expect(dirtyOf(failed), 'quit sees the draft').toBe(true);
});
it.each([true, false])('refreshes agent state on an equal hash: %s', working => {
  const state = loaded(working ? {} : { readOnlyReason: 'agent_working' });
  const next = reduceSession(state, { type: 'disk', file: file(working ? { readOnlyReason: 'agent_working' } : {}) });
  expect(next.working, 'the read supplies current agent state').toBe(working);
});

it('clears a read failure when the file returns', () => {
  const state = run([{ type: 'edit', text: 'draft' }, { type: 'failed', code: 'not_found', message: 'missing' }, { type: 'disk', file: file() }], loaded());
  expect(state.message, 'successful read clears the read failure').toBeUndefined();
  expect(state.buffer, 'the draft is retained').toBe('draft');
});

it('retains the failed save reason through a read of unsaved text', () => {
  const state = run([{ type: 'loaded', file: file() }, { type: 'edit', text: 'draft' }, { type: 'save_failed', message: 'disk full' }, { type: 'disk', file: file() }]);
  expect(state.message).toBe('disk full');
});

it('clears the agent working refusal after a writable read', () => {
  const state = run([{ type: 'edit', text: 'draft' }, { type: 'save_failed', message: 'the agent is working', reason: 'agent_working' }, { type: 'disk', file: file() }], loaded());
  expect(state.message).toBeUndefined();
  expect(state.buffer).toBe('draft');
});

describe('text that the user gives up during a save', () => {
  const saving = run([{ type: 'edit', text: 'submitted' }, { type: 'saving' }, { type: 'discard' }], loaded());
  const other = file({ text: 'other', sha256: 'c'.repeat(64) });

  it.each([
    ['is what the save stored', { type: 'saved', text: 'submitted', sha256: 'd'.repeat(64), blobId: '' }, 'submitted'],
    ['is what another writer stored', { type: 'save_conflict', sha256: other.sha256, disk: other }, 'other'],
    ['is the loaded text when the save failed', { type: 'save_failed', message: 'disk full' }, loaded().buffer],
  ] as const)('%s', (_name, answer, text) => {
    const state = reduceSession(saving, answer);
    expect([state.buffer, dirtyOf(state), state.conflict, state.saving], 'the text without a draft or a conflict').toEqual([text, false, false, false]);
    expect(run([{ type: 'edit', text: 'one' }, { type: 'saving' }, { type: 'edit', text: 'two' }, { type: 'saved', text: 'one', sha256: 'e'.repeat(64), blobId: '' }], state).buffer, 'the next save keeps later typing').toBe('two');
  });

  it('stays given up when the watch of the file reports the write before the save answers', () => {
    const echoed = reduceSession(saving, { type: 'disk', file: file({ text: 'submitted', sha256: 'd'.repeat(64) }) });
    expect([echoed.buffer, echoed.saving, echoed.discarded], 'the text on disk, with the mark while the save runs').toEqual(['submitted', true, true]);
    const failed = reduceSession(echoed, { type: 'save_failed', message: 'disk full' });
    expect([failed.buffer, failed.saving, failed.discarded], 'the answer ends the mark').toEqual(['submitted', false, undefined]);
  });

  it('is typed text again after the next edit', () => {
    const state = run([{ type: 'edit', text: 'newer' }, { type: 'saved', text: 'submitted', sha256: 'd'.repeat(64), blobId: '' }], saving);
    expect([state.buffer, dirtyOf(state)], 'the newer text is a draft').toEqual(['newer', true]);
  });

  it('is gone at once without a save', () => {
    const state = run([{ type: 'edit', text: 'draft' }, { type: 'discard' }], loaded());
    expect([state.buffer, state.discarded], 'the loaded text, with nothing to wait for').toEqual([loaded().buffer, undefined]);
  });
});
