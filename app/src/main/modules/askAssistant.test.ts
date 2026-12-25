import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import type { Caller } from '../../core/commands/index';
import type { NoticeDeliveryKind, NoticeSource } from '../../core/inbox/delivery/types';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import { SqliteTreeService } from '../../core/tree/index';
import { createNoticeDelivery, linkCheck } from './ask';

const noDialog = (): undefined => undefined;
/** The end of a typed line reaches the planner through a promise. */
const lineEnded = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function start() {
  const db = openStore(':memory:');
  onTestFinished(() => db.close());
  const tree = new SqliteTreeService(db);
  const registry = new AssistantRegistry({ db, tree });
  return { tree, registry, folderId: tree.createFolder({ titleSource: 'user', title: 'Work' }).id };
}

describe('the notices of a session of the assistant', () => {
  async function rig() {
    const { registry, folderId } = start();
    const sessions = new FakeSessionService();
    registry.begin('helper', folderId);
    for (const id of ['helper', 'other']) await sessions.create({ id, folderId, cwd: '/tmp' });
    const typed = vi.spyOn(sessions, 'sendText');
    const delivery = createNoticeDelivery(sessions, registry, noDialog);
    /** Queues one notice for an idle session and answers how it was reported and what was typed. */
    const send = async (sessionId: string, source?: NoticeSource): Promise<{ reported: NoticeDeliveryKind[]; typed: unknown[][] }> => {
      const reported: NoticeDeliveryKind[] = [];
      typed.mockClear();
      delivery.enqueue({ recordId: `${sessionId}-${source ?? 'none'}`, sessionId, noticeLine: 'line', contextLine: 'context', ...(source === undefined ? {} : { source }), onDelivered: (how) => reported.push(how) });
      delivery.flush(sessionId);
      await lineEnded();
      return { reported, typed: typed.mock.calls.map((call) => [...call]) };
    };
    return { registry, delivery, send };
  }

  it.each(['ask', 'access', 'coord', undefined] as const)('drops a notice of the source %s and reports failed', async (source) => {
    const { delivery, send } = await rig();
    expect(await send('helper', source), 'nothing is typed into the assistant').toEqual({ reported: ['failed'], typed: [] });
    expect(delivery.takeContext('helper'), 'its next prompt carries no line of the notice').toEqual([]);
  });

  it('handles an ordinary notice and answers session membership after the database closes', async () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const registry = new AssistantRegistry({ db, tree });
    registry.begin('helper', 'f1');
    const sessions = new FakeSessionService();
    await sessions.create({ id: 'other', folderId: 'f1', cwd: '/tmp' });
    const typed = vi.spyOn(sessions, 'sendText');
    const reported: NoticeDeliveryKind[] = [];
    const delivery = createNoticeDelivery(sessions, registry, noDialog);
    db.close();
    delivery.enqueue({ recordId: 'closed', sessionId: 'other', source: 'ask', noticeLine: 'line', contextLine: 'context', onDelivered: (how) => reported.push(how) });
    delivery.flush('other');
    await lineEnded();
    expect(reported, 'the ordinary notice is delivered').toEqual(['notice']);
    expect(typed.mock.calls, 'the line reaches the ordinary session, under the guard of typed text').toEqual([['other', 'line', expect.any(Function)]]);
    expect(registry.isAssistantSession('HELPER'), 'the assistant id remains known').toBe(true);
    expect(registry.isAssistantSession('other'), 'the ordinary session remains ordinary').toBe(false);
  });

  it('types a notice of the assistant module', async () => {
    const { send } = await rig();
    expect(await send('helper', 'assistant'), 'the line reaches the assistant, under the guard of typed text').toEqual({ reported: ['notice'], typed: [['helper', 'line', expect.any(Function)]] });
  });

  it('drops the notices of a former session of the assistant too', async () => {
    const { registry, send } = await rig();
    registry.clear('helper');
    registry.retire('helper');
    expect(await send('helper', 'ask'), 'the row decides, not the present session').toEqual({ reported: ['failed'], typed: [] });
  });

  it.each(['ask', 'access', 'coord', 'assistant', undefined] as const)('types a notice of the source %s into another session', async (source) => {
    const { send } = await rig();
    expect(await send('other', source), 'every source reaches an ordinary session, under the guard of typed text').toEqual({ reported: ['notice'], typed: [['other', 'line', expect.any(Function)]] });
  });
});

describe('the link of a question', () => {
  function rig() {
    const { tree, registry, folderId } = start();
    const leaf = (surfaceId: string): string => tree.createLeaf({ titleSource: 'user', title: surfaceId, parentId: folderId, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId }).id;
    registry.begin('helper', folderId);
    const check = linkCheck(tree, registry);
    const agent = { kind: 'mcp', sessionId: 'agent', folderId } as const;
    const code = (nodeId: string, caller: Caller & { kind: 'mcp' } = agent): string => {
      try {
        check(caller, nodeId);
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code ?? String(error);
      }
    };
    return { tree, registry, agent, code, helperLeaf: leaf('helper'), otherLeaf: leaf('other'), folderId };
  }

  it('is refused to the leaf of an assistant session in the caller\'s own folder', () => {
    const { registry, agent, code, helperLeaf } = rig();
    expect(code(helperLeaf), 'a caller without a tool set').toBe('out_of_scope');
    expect(code(helperLeaf, { ...agent, toolSet: 'default' }), 'a caller with the default set').toBe('out_of_scope');
    registry.clear('helper');
    registry.retire('helper');
    expect(code(helperLeaf), 'the leaf of a retired session').toBe('out_of_scope');
  });

  it('passes for the assistant itself and for another leaf of the folder', () => {
    const { agent, code, helperLeaf, otherLeaf, folderId } = rig();
    expect(code(helperLeaf, { ...agent, sessionId: 'helper', toolSet: 'assistant' }), 'the assistant links to its own leaf').toBe('ok');
    expect(code(otherLeaf), 'the leaf of an ordinary session').toBe('ok');
    expect(code(folderId), 'the folder of the caller').toBe('ok');
  });

  it('is refused to a node outside the caller\'s folder, also for the assistant', () => {
    const { tree, agent, code } = rig();
    const outside = tree.createFolder({ titleSource: 'user', title: 'Elsewhere' }).id;
    expect(code(outside), 'a folder beside the caller\'s').toBe('out_of_scope');
    expect(code(outside, { ...agent, toolSet: 'assistant' }), 'the tool set of the assistant does not widen its folder').toBe('out_of_scope');
    expect(code('missing'), 'an unknown node').toBe('not_found');
  });
});
