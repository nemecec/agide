import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../commands/CommandRegistry';
import { requireInScope } from '../../commands/scope';
import type { Caller, CommandResult } from '../../commands/types';
import { openStore } from '../../store/index';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { askCommandError, createAskHandlers, registerAskCommands } from '../askCommands';
import { ASK_OPEN_PER_SESSION, AskError, type AskRecord, type InboxAskResult } from '../askTypes';
import { ScriptedDeliverySessions } from '../delivery/ScriptedDeliverySessions';
import { SessionNoticePlanner } from '../delivery/SessionNoticePlanner';
import { POST_LIMIT, PostRate } from '../postRate';
import { SqliteInboxService } from '../SqliteInboxService';
import { InboxError } from '../types';
import { SqliteAskService } from './SqliteAskService';

function rig(options: { readonly rate?: PostRate } = {}) {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new ScriptedDeliverySessions();
  const ask = new SqliteAskService({ db, inbox, delivery: new SessionNoticePlanner(sessions) });
  const registry = new CommandRegistry();
  registerAskCommands(registry, createAskHandlers({ ask, linkInScope: (caller, nodeId) => requireInScope(tree, caller, nodeId), ...(options.rate === undefined ? {} : { rate: options.rate }) }));
  const project = tree.createFolder({ titleSource: 'user', title: 'Project' });
  const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
  const agent = (sessionId = 's1'): Caller => ({ kind: 'mcp', sessionId, folderId: project.id });
  const ui: Caller = { kind: 'ui' };
  return { tree, inbox, sessions, ask, registry, project, other, agent, ui };
}

const question = (extra: Record<string, unknown> = {}) => ({ question: 'Ship it?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], ...extra });
const codeOf = (result: CommandResult): string => (result.ok ? 'ok' : result.error.code);

describe('the inbox_ask, inbox_ask_result and inbox_answer commands', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-04T10:00:00.000Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks for an agent, takes the answer from the user and returns it in the call', async () => {
    const { registry, inbox, agent, ui, project } = rig();
    const call = registry.invoke('inbox_ask', question(), agent());
    await vi.advanceTimersByTimeAsync(0);
    const item = inbox.list({ kinds: ['input'] })[0];
    expect(item?.folderId, 'the item belongs to the folder of the asking session').toBe(project.id);
    expect(item?.sessionId, 'and to the asking session').toBe('s1');
    const answered = await registry.invoke('inbox_answer', { itemId: item?.id, choice: 'no' }, ui);
    expect(answered.ok && (answered.value as AskRecord).answer?.choice, 'inbox_answer returns the record with the choice').toBe('no');
    const result = await call;
    expect(result.ok && result.value, 'the call returns the answer').toMatchObject({ status: 'answered', choice: 'no', askId: item?.id });
  });

  it('counts each question towards the post rate of its session and refuses a question once the rate is reached', async () => {
    const rate = new PostRate();
    const { registry, agent, inbox } = rig({ rate });
    await vi.advanceTimersByTimeAsync(0);
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent())), 'a question within the rate').toBe('ok');
    for (let index = 1; index < POST_LIMIT; index += 1) expect(rate.take('s1'), `post ${index} after the question fits the rate`).toBe(true);
    expect(rate.take('s1'), 'the question took one place of the rate').toBe(false);
    const refused = await registry.invoke('inbox_ask', question({ wait: false }), agent());
    expect(codeOf(refused), 'a question past the rate').toBe('limit_reached');
    expect(inbox.list({ kinds: ['input'], sessionId: 's1' }), 'the refused question posted no item').toHaveLength(1);
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent('s2'))), 'another session keeps its own rate').toBe('ok');
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent())), 'the window passes').toBe('ok');
  });

  it('leaves the post rate untouched when the service refuses a question at the open-ask limit', async () => {
    const rate = new PostRate();
    const { registry, agent } = rig({ rate });
    await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < ASK_OPEN_PER_SESSION; index += 1) {
      expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent())), `open question ${index + 1}`).toBe('ok');
    }
    for (let retry = 0; retry < POST_LIMIT; retry += 1) {
      expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent())), `retry ${retry + 1} at the open-ask limit`).toBe('limit_reached');
    }
    for (let index = ASK_OPEN_PER_SESSION; index < POST_LIMIT; index += 1) expect(rate.take('s1'), `post ${index + 1} still fits the rate`).toBe(true);
    expect(rate.take('s1'), 'only the accepted questions took a place').toBe(false);
  });

  it('leaves the post rate untouched when the inbox refuses the item of a question', async () => {
    const rate = new PostRate();
    const { registry, inbox } = rig({ rate });
    await vi.advanceTimersByTimeAsync(0);
    const gone: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'a folder that is gone' };
    for (let retry = 0; retry < POST_LIMIT; retry += 1) {
      expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), gone)), `retry ${retry + 1} into a folder that is gone`).toBe('invalid_input');
    }
    expect(inbox.list(), 'nothing was posted').toHaveLength(0);
    for (let index = 0; index < POST_LIMIT; index += 1) expect(rate.take('s1'), `post ${index + 1} still fits the rate`).toBe(true);
  });

  it('refuses schema errors before the service sees them', async () => {
    const { registry, agent, inbox } = rig();
    const bad: [string, Record<string, unknown>][] = [
      ['an option id outside [a-z0-9_-]', question({ options: [{ id: 'Yes!', label: 'Yes' }] })],
      ['two options with one id', question({ options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] })],
      ['neither options nor free text', { question: 'Why?', allowFreeText: false }],
      ['a wait below the minimum', question({ timeoutSeconds: 5 })],
      ['a wait above the maximum', question({ timeoutSeconds: 7200 })],
      ['a question over 140 characters', question({ question: 'x'.repeat(141) })],
      ['more than six options', question({ options: Array.from({ length: 7 }, (_, n) => ({ id: `o${n}`, label: 'L' })) })],
      ['a label over 60 characters', question({ options: [{ id: 'a', label: 'L'.repeat(61) }] })],
      ['an unknown field', question({ urgency: 'high' })],
    ];
    for (const [what, input] of bad) expect(codeOf(await registry.invoke('inbox_ask', input, agent())), what).toBe('invalid_input');
    expect(inbox.list().length, 'no item was posted').toBe(0);
  });

  it('keeps inbox_ask and inbox_ask_result for agents and inbox_answer for the user', async () => {
    const { registry, agent, ui } = rig();
    expect(codeOf(await registry.invoke('inbox_ask', question(), ui)), 'the user does not ask through inbox_ask').toBe('invalid_input');
    expect(codeOf(await registry.invoke('inbox_ask_result', { askId: 'a1' }, ui)), 'the user does not read through inbox_ask_result').toBe('invalid_input');
    expect(codeOf(await registry.invoke('inbox_answer', { itemId: 'a1', choice: 'yes' }, agent())), 'an agent cannot answer for the user').toBe('not_found');
    expect(registry.get('inbox_answer')?.mcp, 'inbox_answer is no tool').toBe(false);
  });

  it('checks that a linked node is in the caller\'s folder', async () => {
    const { registry, tree, inbox, agent, project, other } = rig();
    const inside = tree.createLeaf({ titleSource: 'user', title: 'Plan', parentId: project.id, surfaceType: 'note', surfaceId: 'n1' });
    const outside = tree.createLeaf({ titleSource: 'user', title: 'Secret', parentId: other.id, surfaceType: 'note', surfaceId: 'n2' });
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false, link: { nodeId: outside.id } }), agent())), 'a node of another folder').toBe('out_of_scope');
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false, link: { nodeId: 'missing' } }), agent())), 'an unknown node').toBe('not_found');
    expect(inbox.list().length, 'a refused link posts nothing').toBe(0);
    const asked = await registry.invoke('inbox_ask', question({ wait: false, link: { nodeId: inside.id, url: 'https://example.org/pr/1' } }), agent());
    const askId = asked.ok ? (asked.value as InboxAskResult).askId : '';
    expect(inbox.get(askId)?.linkNodeId, 'a node in the folder is linked').toBe(inside.id);
    expect(inbox.get(askId)?.linkAnchor, 'the url is kept as the anchor').toEqual({ url: 'https://example.org/pr/1' });
  });

  it('answers limit_reached for a fourth open question of a session', async () => {
    const { registry, agent } = rig();
    for (let n = 0; n < 3; n += 1) expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent())), `question ${n + 1}`).toBe('ok');
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent())), 'the fourth is refused').toBe('limit_reached');
    expect(codeOf(await registry.invoke('inbox_ask', question({ wait: false }), agent('s2'))), 'another session has its own limit').toBe('ok');
  });

  it('passes the call\'s signal on, so a cancelled call closes', async () => {
    const { registry, ask, agent, inbox } = rig();
    const controller = new AbortController();
    const call = registry.invoke('inbox_ask', question(), agent(), controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    const askId = inbox.list({ kinds: ['input'] })[0]?.id ?? '';
    controller.abort();
    const result = await call;
    expect(result.ok && result.value, 'the cancelled call returns').toMatchObject({ status: 'timeout', askId });
    expect(ask.get(askId)?.callState, 'the ask records the closed call').toBe('closed');
  });

  it('returns timeout before the effective limit and not earlier', async () => {
    const { registry, agent } = rig();
    let settled = false;
    const call = registry.invoke('inbox_ask', question({ timeoutSeconds: 60 }), agent()).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(54_999);
    expect(settled, 'the call still waits just before the margin').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await call).ok && ((await call) as { value: InboxAskResult }).value.status, 'timeout 5 seconds before the limit').toBe('timeout');
  });

  it('copies the tool use id of the MCP call into the ask', async () => {
    const { registry, ask, agent } = rig();
    const asked = await registry.invoke('inbox_ask', question({ wait: false }), agent(), undefined, 'toolu_01');
    expect(asked.ok && ask.get((asked.value as InboxAskResult).askId)?.toolUseId, 'the card can find the call in the transcript').toBe('toolu_01');
  });

  it('answers not_found to inbox_ask_result for a question of another session', async () => {
    const { registry, agent } = rig();
    const asked = await registry.invoke('inbox_ask', question({ wait: false }), agent());
    const askId = asked.ok ? (asked.value as InboxAskResult).askId : '';
    expect(codeOf(await registry.invoke('inbox_ask_result', { askId }, agent('s2'))), 'another session').toBe('not_found');
    const own = await registry.invoke('inbox_ask_result', { askId }, agent());
    expect(own.ok && own.value, 'the asking session').toEqual({ status: 'pending', askId });
  });

  it('maps a wrong answer to invalid_input and a second answer to failed with the service\'s message', async () => {
    const { registry, agent, ui } = rig();
    const asked = await registry.invoke('inbox_ask', question({ wait: false }), agent());
    const itemId = asked.ok ? (asked.value as InboxAskResult).askId : '';
    expect(codeOf(await registry.invoke('inbox_answer', { itemId, choice: 'maybe' }, ui)), 'an id that is no option').toBe('invalid_input');
    expect(codeOf(await registry.invoke('inbox_answer', { itemId, text: 'free' }, ui)), 'free text where none is allowed').toBe('invalid_input');
    expect(codeOf(await registry.invoke('inbox_answer', { itemId: 'missing', choice: 'yes' }, ui)), 'an unknown question').toBe('not_found');
    expect(codeOf(await registry.invoke('inbox_answer', { itemId, choice: 'yes' }, ui)), 'the first answer').toBe('ok');
    const second = await registry.invoke('inbox_answer', { itemId, choice: 'no' }, ui);
    expect(second.ok ? undefined : second.error, 'a second answer fails with the service\'s message').toEqual({ code: 'failed', message: 'the question is already answered or withdrawn' });
  });

  it('returns the chosen id to the asking session and does nothing else with an option', async () => {
    const { registry, agent, ui, inbox, sessions } = rig();
    sessions.set('s1', 'busy');
    const asked = await registry.invoke('inbox_ask', question({ wait: false, options: [{ id: 'deploy', label: 'Deploy to production' }] }), agent());
    const itemId = asked.ok ? (asked.value as InboxAskResult).askId : '';
    const before = new Set(registry.list().map((command) => command.id));
    await registry.invoke('inbox_answer', { itemId, choice: 'deploy' }, ui);
    expect(inbox.list({ states: ['new', 'seen', 'snoozed', 'done'] }).map((item) => item.id), 'no other item was posted').toEqual([itemId]);
    expect(sessions.typed.concat(sessions.written), 'nothing reaches a busy session').toEqual([]);
    expect(new Set(registry.list().map((command) => command.id)), 'no command ran or registered').toEqual(before);
    const read = await registry.invoke('inbox_ask_result', { itemId: undefined, askId: itemId }, agent());
    expect(codeOf(read), 'an unknown field is refused').toBe('invalid_input');
    const result = await registry.invoke('inbox_ask_result', { askId: itemId }, agent());
    expect(result.ok && result.value, 'the session reads the option id').toMatchObject({ status: 'answered', choice: 'deploy' });
  });

  it('maps service and inbox errors to command errors', () => {
    const code = (error: unknown): string => {
      try {
        askCommandError(error);
      } catch (thrown) {
        return (thrown as { code?: string }).code ?? 'rethrown';
      }
      return 'returned';
    };
    expect(code(new AskError('not_found', 'x')), 'not_found keeps its name').toBe('not_found');
    expect(code(new AskError('limit_reached', 'x')), 'limit_reached keeps its name').toBe('limit_reached');
    expect(code(new AskError('invalid', 'x')), 'invalid is invalid input').toBe('invalid_input');
    expect(code(new AskError('invalid_state', 'x')), 'invalid_state fails').toBe('failed');
    expect(code(new InboxError('invalid', 'x')), 'an inbox error of the item is invalid input').toBe('invalid_input');
    expect(code(new InboxError('not_found', 'x')), 'an inbox not_found stays not_found').toBe('not_found');
    expect(code(new Error('boom')), 'other errors pass through').toBe('rethrown');
  });
});
