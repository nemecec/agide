// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import { renderHook } from '../../testing/render';
import { installNoteServer, makeNote } from './noteFake.setup';
import { useNoteMeta } from './useNoteMeta';

it('keeps the newest state of a note when an earlier read answers late', async () => {
  const server = installNoteServer();
  const hook = await renderHook(() => useNoteMeta('n1'));
  const answers: ((value: unknown) => void)[] = [];
  server.fake.respond('note_get', () => new Promise((resolve) => answers.push(resolve)));
  await act(async () => {
    server.fake.emit({ type: 'note.meta_changed', noteId: 'n1' });
    server.fake.emit({ type: 'note.meta_changed', noteId: 'n1' });
  });
  await act(async () => answers[1]!(makeNote({ pendingProposals: 0, title: 'New' })));
  await act(async () => answers[0]!(makeNote({ pendingProposals: 1, title: 'Old' })));
  expect(hook.current()).toMatchObject({ pendingProposals: 0, title: 'New' });
  await hook.unmount();
});
