import { describe, expect, it } from 'vitest';
import { dirtyOf, initialDocument, reduceDocument, type DocumentAction, type DocumentState } from './documentBuffer';

const run = (actions: readonly DocumentAction[], from: DocumentState = initialDocument): DocumentState => actions.reduce(reduceDocument, from);
const loaded = (text: string, version: number | string = 1): DocumentState => run([{ type: 'loaded', text, version }]);

describe('document buffer', () => {
  it('starts loading and shows the text once it is loaded, clean', () => {
    expect(initialDocument.status, 'before the load').toBe('loading');
    const state = loaded('hello');
    expect(state, 'the loaded text is the buffer and the base').toMatchObject({ status: 'ready', base: 'hello', buffer: 'hello', version: 1 });
    expect(dirtyOf(state), 'a loaded text is clean').toBe(false);
  });

  it('is dirty after an edit and clean again after the save, and keeps text typed while the save ran', () => {
    const edited = run([{ type: 'edit', text: 'hello world' }], loaded('hello'));
    expect(dirtyOf(edited), 'an edit makes the buffer dirty').toBe(true);
    const saving = run([{ type: 'saving' }], edited);
    const typedMore = run([{ type: 'edit', text: 'hello world!' }], saving);
    const saved = run([{ type: 'saved', text: 'hello world', version: 2 }], typedMore);
    expect(saved, 'the save moves the base and the version only').toMatchObject({ base: 'hello world', buffer: 'hello world!', version: 2, saving: false });
    expect(dirtyOf(saved), 'the text typed during the save is still unsaved').toBe(true);
  });

  it('ends a save that stored nothing without touching the text, the base or the version', () => {
    const state = run([{ type: 'edit', text: 'x' }, { type: 'saving' }, { type: 'save_ended' }], loaded('a', 3));
    expect(state, 'only the saving flag goes').toMatchObject({ saving: false, buffer: 'x', base: 'a', version: 3 });
    expect(state.message, 'no failure is reported for a save that met a newer text').toBeUndefined();
  });

  it('keeps the text and says why when a save fails', () => {
    const state = run([{ type: 'edit', text: 'x' }, { type: 'saving' }, { type: 'save_failed', message: 'no disk' }], loaded('a'));
    expect(state, 'the failure is shown and the buffer stays').toMatchObject({ message: 'no disk', saving: false, buffer: 'x', base: 'a' });
    expect(run([{ type: 'edit', text: 'xy' }], state).message, 'the next edit clears the message').toBeUndefined();
  });

  it('follows a remote change silently while the buffer is clean, and marks the lines of an agent', () => {
    const state = run([{ type: 'remote', text: 'a\nb\nagent', version: 2, by: 'agent' }], loaded('a\nb'));
    expect(state, 'the text is replaced').toMatchObject({ buffer: 'a\nb\nagent', base: 'a\nb\nagent', version: 2 });
    expect(state.marks, 'the new line carries the agent mark').toEqual([{ startLine: 3, endLine: 3 }]);
    expect(run([{ type: 'remote', text: 'a\nB', version: 2, by: 'disk' }], loaded('a\nb')).marks, 'a change from disk carries no agent mark').toEqual([]);
  });

  it('clears the agent mark when the user edits or has seen it', () => {
    const marked = run([{ type: 'remote', text: 'a\nagent', version: 2, by: 'agent' }], loaded('a'));
    expect(run([{ type: 'seen' }], marked).marks, 'seen').toEqual([]);
    expect(run([{ type: 'edit', text: 'a\nagent!' }], marked).marks, 'an edit of the user').toEqual([]);
    expect(run([{ type: 'seen' }], loaded('a')).marks, 'seen without marks leaves the state alone').toEqual([]);
  });

  it('merges a remote change into unsaved edits when it touches no line the user changed', () => {
    const state = run([{ type: 'edit', text: 'a\nb\nC' }, { type: 'remote', text: 'A\nb\nc', version: 2, by: 'agent' }], loaded('a\nb\nc'));
    expect(state.conflict, 'no conflict').toBeUndefined();
    expect(state, 'both changes are in the buffer, and the base is the remote text').toMatchObject({ buffer: 'A\nb\nC', base: 'A\nb\nc', version: 2 });
    expect(dirtyOf(state), 'the user edit still needs saving').toBe(true);
    expect(state.marks, 'the merged line of the agent is marked').toEqual([{ startLine: 1, endLine: 1 }]);
  });

  it('keeps the conflict while the user types on, and ends it when the buffer becomes the other text', () => {
    const conflicted = run([{ type: 'edit', text: 'mine' }, { type: 'remote', text: 'theirs', version: 2, by: 'agent' }], loaded('a'));
    expect(run([{ type: 'edit', text: 'mine and more' }], conflicted)).toMatchObject({ base: 'a', buffer: 'mine and more', version: 1, conflict: { theirs: 'theirs', version: 2 } });
    const reloaded = run([{ type: 'edit', text: 'theirs' }], conflicted);
    expect(reloaded, 'the other text of the conflict is the stored one').toMatchObject({ base: 'theirs', buffer: 'theirs', version: 2 });
    expect(reloaded.conflict).toBeUndefined();
  });

  it('shows a conflict when the remote change touches a line the user changed, and keeps both texts', () => {
    const state = run([{ type: 'edit', text: 'mine' }, { type: 'remote', text: 'theirs', version: 2, by: 'disk' }], loaded('a'));
    expect(state.conflict, 'the other text waits in the banner').toEqual({ theirs: 'theirs', version: 2, by: 'disk' });
    expect(state, 'the buffer, base and version are untouched').toMatchObject({ buffer: 'mine', base: 'a', version: 1 });
  });

  it('keeps the user text after "Keep mine": the base becomes the other text so that the next save replaces it', () => {
    const conflicted = run([{ type: 'edit', text: 'mine' }, { type: 'remote', text: 'theirs', version: 2, by: 'agent' }], loaded('a'));
    const kept = run([{ type: 'keep_mine' }], conflicted);
    expect(kept.conflict, 'the banner is gone').toBeUndefined();
    expect(kept, 'the next save carries the version of the other text').toMatchObject({ buffer: 'mine', base: 'theirs', version: 2 });
    expect(dirtyOf(kept), 'the user text is still unsaved').toBe(true);
    expect(run([{ type: 'keep_mine' }], loaded('a')), 'without a conflict nothing changes').toMatchObject({ base: 'a' });
  });

  it('reloads the other text after "Reload"', () => {
    const conflicted = run([{ type: 'edit', text: 'mine' }, { type: 'remote', text: 'theirs', version: 2, by: 'disk' }], loaded('a'));
    const reloaded = run([{ type: 'loaded', text: conflicted.conflict!.theirs, version: conflicted.conflict!.version }], conflicted);
    expect(reloaded, 'the buffer is the other text and clean').toMatchObject({ buffer: 'theirs', base: 'theirs', version: 2 });
    expect(reloaded.conflict, 'the banner is gone').toBeUndefined();
  });

  it('takes a conflict the save reported as well', () => {
    const state = run([{ type: 'edit', text: 'mine' }, { type: 'saving' }, { type: 'conflict', theirs: 'theirs', version: 3, by: 'user' }], loaded('a'));
    expect(state, 'the save stopped and the banner shows').toMatchObject({ saving: false, conflict: { theirs: 'theirs', version: 3 } });
  });

  it('treats the echo of its own save as the saved text', () => {
    const state = run([{ type: 'edit', text: 'mine' }, { type: 'saving' }, { type: 'remote', text: 'mine', version: 2, by: 'user' }], loaded('a'));
    expect(state, 'no conflict and no mark').toMatchObject({ base: 'mine', buffer: 'mine', version: 2 });
    expect(state.conflict).toBeUndefined();
  });

  it('ignores a remote change before the text is loaded, and keeps the text of a failed load out of the buffer', () => {
    expect(run([{ type: 'remote', text: 'x', version: 2, by: 'agent' }]).status, 'still loading').toBe('loading');
    expect(run([{ type: 'failed', message: 'gone' }]), 'a failure').toMatchObject({ status: 'failed', message: 'gone' });
    expect(dirtyOf(run([{ type: 'failed', message: 'gone' }])), 'a failed load is never dirty').toBe(false);
  });
});
