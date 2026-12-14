import { expect, it } from 'vitest';
import { FakeSessionService } from '../session/FakeSessionService';
import { MemorySessionRefsStore } from './index';
import { createAddReviewLabel } from './addReviewLabel';

/** The checks of the tool that the transcript read in between can change: the session can end while the tool reads. */

const KEY = 'sample/repo#7';

async function rig(catchUp: (sessions: FakeSessionService, id: string) => Promise<void>) {
  const sessions = new FakeSessionService();
  const session = await sessions.create({ folderId: 'work', cwd: '/nonexistent', title: 'Garden shed' });
  const store = new MemorySessionRefsStore();
  const add = createAddReviewLabel({ store, sessions, tree: { list: () => [] }, catchUp: (id) => catchUp(sessions, id) });
  const call = (ref = KEY) => add({ ref }, { caller: { kind: 'mcp', sessionId: session.id, folderId: 'work' } });
  return { sessions, session, store, call };
}

it('refuses a session that exits while the tool reads its transcript, and writes nothing', async () => {
  const f = await rig(async (sessions, id) => {
    sessions.exit(id);
  });
  await expect(f.call(), 'the session has no running process after the read').rejects.toMatchObject({ code: 'out_of_scope' });
  expect(f.store.labelsOf(f.session.id), 'no label for a session that ended').toEqual([]);
});

it('says that the session is unknown when it is closed while the tool reads its transcript', async () => {
  const f = await rig(async (sessions, id) => {
    await sessions.close(id);
  });
  await expect(f.call(), 'the session is gone after the read').rejects.toMatchObject({ code: 'not_found' });
});
