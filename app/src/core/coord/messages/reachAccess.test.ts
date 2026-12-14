import { describe, expect, it, vi } from 'vitest';
import { AccessRefusal, type AccessCheck, type AccessRequestRecord, type AccessTarget } from '../../access/types';
import { CoordError, MESSAGE_BODY_MAX, MESSAGE_SUBJECT_MAX, type GrantedMessage, type GrantedOutcome, type MessageSessionFacts } from '../types';
import { brokerReachGrants, createReachAccessHandler } from './reachAccess';

const MESSAGE_ID = 'msg_00000000-0000-4000-8000-000000000001';

const record = (input: Record<string, unknown> = { messageId: MESSAGE_ID, subject: 'status', body: 'all green' }): AccessRequestRecord => ({
  requestId: 'r1',
  sessionId: 'w1',
  action: 'message.reach',
  target: { kind: 'session', id: 't1', nodeId: 'leaf-t1' },
  input,
  offered: ['once', 'session', 'always'],
  state: 'pending',
  performed: false,
  callState: 'waiting',
  delivery: 'none',
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-02T10:00:00.000Z',
});

const titles: Record<string, string> = { w1: 'Agent one', t1: 'Task one' };
const facts = {
  session: (id: string): MessageSessionFacts | undefined => (titles[id] === undefined ? undefined : { title: titles[id] ?? '', status: 'busy' }),
};

function build(deliver: (senderId: string, recipientId: string, message: GrantedMessage) => GrantedOutcome = () => 'delivered') {
  const delivered: [string, string, GrantedMessage][] = [];
  const allowStartedTasks = vi.fn();
  const handler = createReachAccessHandler({
    messages: {
      deliverGranted: (senderId, recipientId, message) => {
        delivered.push([senderId, recipientId, message]);
        return deliver(senderId, recipientId, message);
      },
    },
    facts,
    allowStartedTasks,
  });
  return { handler, delivered, allowStartedTasks };
}

const target = (): AccessTarget => ({ kind: 'session', id: 't1', nodeId: 'leaf-t1' });

describe('the message.reach action', () => {
  it('offers once, session and always for any task session', () => {
    expect(build().handler.offered(target(), 'w1'), 'the three scopes').toEqual(['once', 'session', 'always']);
  });

  it('shows the titles of the sender and the task session, and the message as the agent wrote it', async () => {
    expect(await build().handler.detail(record()), 'the card detail').toEqual({ targetTitle: 'Task one', message: { fromTitle: 'Agent one', subject: 'status', body: 'all green' } });
  });

  it('shows empty titles for a session that is gone', async () => {
    const { handler } = build();
    const gone = { ...record(), sessionId: 'gone', target: { kind: 'session' as const, id: 'gone-task', nodeId: 'x' } };
    expect(await handler.detail(gone), 'no title to show').toEqual({ targetTitle: '', message: { fromTitle: '', subject: 'status', body: 'all green' } });
  });

  it('cuts a subject and a body that are longer than a message may be', async () => {
    const { message } = await build().handler.detail(record({ messageId: MESSAGE_ID, subject: 's'.repeat(MESSAGE_SUBJECT_MAX + 50), body: 'b'.repeat(MESSAGE_BODY_MAX + 50) }));
    expect([...(message?.subject ?? '')].length, 'the subject').toBe(MESSAGE_SUBJECT_MAX);
    expect([...(message?.body ?? '')].length, 'the body').toBe(MESSAGE_BODY_MAX);
  });

  it.each([
    ['no message id', { subject: 's', body: 'b' }],
    ['a message id of another form', { messageId: 'abc', subject: 's', body: 'b' }],
    ['a subject that is no text', { messageId: MESSAGE_ID, subject: 5, body: 'b' }],
    ['a body that is no text', { messageId: MESSAGE_ID, subject: 's', body: { text: 'b' } }],
  ])('refuses a request that holds %s, in the detail and at the delivery, and delivers nothing', async (_name, input) => {
    const { handler, delivered } = build();
    await expect(handler.detail(record(input)), 'the detail').rejects.toMatchObject({ name: 'AccessRefusal', reason: 'failed', message: 'the request holds no message' });
    await expect(handler.perform(record(input), {}), 'the delivery').rejects.toMatchObject({ name: 'AccessRefusal', reason: 'failed' });
    expect(delivered, 'nothing delivered').toEqual([]);
  });

  it('delivers to the task session of the request for the session of the request, with the stored message, and returns the outcome', async () => {
    const { handler, delivered } = build();
    expect(await handler.perform(record(), {}), 'the id and the outcome').toEqual({ messageId: MESSAGE_ID, outcome: 'delivered' });
    expect(delivered, 'the sender, the task session and the message').toEqual([['w1', 't1', { messageId: MESSAGE_ID, subject: 'status', body: 'all green' }]]);
  });

  it('returns limit_reached when the delivery is held back', async () => {
    expect(await build(() => 'limit_reached').handler.perform(record(), {}), 'the limit').toEqual({ messageId: MESSAGE_ID, outcome: 'limit_reached' });
  });

  it('refuses stale when a session is gone and failed with the reason of any other refusal, and lets other errors through', async () => {
    const refusal = async (error: unknown): Promise<unknown> => {
      const { handler } = build(() => {
        throw error;
      });
      return handler.perform(record(), {}).catch((caught: unknown) => caught);
    };
    expect(await refusal(new CoordError('not_found', 'the recipient is gone')), 'a session that is gone').toEqual(new AccessRefusal('stale', 'the recipient is gone'));
    expect(await refusal(new CoordError('refused', 'you are muted')), 'a mute').toEqual(new AccessRefusal('failed', 'you are muted'));
    expect(await refusal(new CoordError('limit_reached', 'x')), 'any other code').toMatchObject({ name: 'AccessRefusal', reason: 'failed' });
    expect(await refusal(new Error('boom')), 'an error that is no refusal').toEqual(new Error('boom'));
  });

  it('sets the setting to allow on the always choice and at no other time', async () => {
    const { handler, allowStartedTasks } = build();
    await handler.detail(record());
    await handler.perform(record(), {});
    expect(allowStartedTasks, 'detail and perform leave the setting').not.toHaveBeenCalled();
    handler.applyAlways?.(target());
    expect(allowStartedTasks, 'the always choice').toHaveBeenCalledTimes(1);
  });
});

describe('brokerReachGrants', () => {
  it('reads a grant of the broker for the sender and the task session and nothing else', () => {
    const asked: [string, string, AccessTarget][] = [];
    const answers = new Map<string, AccessCheck>([['w1\u0000t1', 'allow'], ['w1\u0000t2', 'quiet_deny']]);
    const grants = brokerReachGrants({
      check: (sessionId, action, checked) => {
        asked.push([sessionId, action, checked]);
        return answers.get(`${sessionId}\u0000${checked.id}`) ?? 'ask';
      },
    });
    expect(grants.granted('w1', 't1'), 'a session grant').toBe(true);
    expect(grants.granted('w1', 't2'), 'a deny is no grant').toBe(false);
    expect(grants.granted('w1', 't3'), 'nothing held').toBe(false);
    expect(grants.granted('w2', 't1'), 'another sender').toBe(false);
    expect(asked.every(([, action]) => action === 'message.reach'), 'always the action of the reach').toBe(true);
  });
});
