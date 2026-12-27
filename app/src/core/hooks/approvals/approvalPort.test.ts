import { HookItemMapper } from '../../inbox/HookItemMapper';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { requestHash } from '../../inbox/itemText';
import type { SessionInfo } from '../../session/types';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import type { HookApproval } from '../types';
import { approvalPort } from './approvalPort';
import type { TerminalDialogReminders } from './terminalDialogReminder';

const INPUT = { command: 'make' };
let inbox: InMemoryInboxService;
let folderId: string;
let post: ReturnType<typeof vi.fn>;
let port: ReturnType<typeof approvalPort>;

beforeEach(() => {
  const tree = new InMemoryTreeService();
  inbox = new InMemoryInboxService(tree);
  folderId = tree.createFolder({ titleSource: 'user', title: 'P' }).id;
  post = vi.fn();
  const sessions = new Map<string, SessionInfo>([
    ['pty', { id: 'pty', launchPath: 'pty' } as SessionInfo],
    ['sj', { id: 'sj', launchPath: 'stream-json' } as SessionInfo],
  ]);
  port = approvalPort({ inbox, sessions: { get: (id) => sessions.get(id) }, reminders: { post } as unknown as TerminalDialogReminders });
});

const approval = (sessionId = 'pty', origin = 'hook:PermissionRequest', key = `perm:${sessionId}:${requestHash('Bash', INPUT)}`) =>
  inbox.post({ folderId, kind: 'approval', source: 'hook', origin, sessionId, message: 'Wants to run Bash', textAuthor: 'agent', dedupeKey: key }).item;

describe('the approval port', () => {
  it('holds requests of PTY sessions only', () => {
    expect([port.isPty('pty'), port.isPty('sj'), port.isPty('none')], 'pty, stream-json, unknown').toEqual([true, false, false]);
  });

  it('finds the open mapper item of the request and no other', () => {
    approval('pty', 'mcp:inbox_ask', 'other');
    const item = approval();
    expect(port.itemFor('pty', 'Bash', INPUT), 'the item of the request').toBe(item.id);
    expect(port.itemFor('pty', 'Bash', { command: 'ls' }), 'another call has no item').toBeUndefined();
    inbox.resolve(item.id, 'superseded');
    expect(port.itemFor('pty', 'Bash', INPUT), 'a done item is no hold').toBeUndefined();
  });

  it('resolves an open item and leaves a done one', () => {
    const item = approval();
    port.resolveItem(item.id, 'approved');
    expect(inbox.get(item.id)?.resolution, 'approved').toBe('approved');
    port.resolveItem(item.id, 'expired');
    expect(inbox.get(item.id)?.resolution, 'the first resolution stays').toBe('approved');
  });

  it('tells whether a permission dialog of the session is open: an open approval item of the hooks or an open terminal-dialog reminder', () => {
    expect(port.dialogOpen('pty'), 'no item').toBe(false);
    approval('pty', 'mcp:inbox_ask', 'other');
    approval('other', 'hook:PermissionRequest', 'perm:other');
    expect(port.dialogOpen('pty'), 'an item of another origin or of another session').toBe(false);
    for (const [kind, origin] of [['approval', 'hook:PermissionRequest'], ['approval', 'hook:Notification:permission_prompt'], ['input', 'hooks:terminal_dialog']] as const) {
      const { item } = inbox.post({ folderId, kind, source: 'app', origin, sessionId: 'pty', message: 'A dialog waits', textAuthor: 'app', dedupeKey: `${origin}:pty` });
      expect(port.dialogOpen('pty'), `an open ${origin} item`).toBe(true);
      inbox.resolve(item.id, 'superseded');
      expect(port.dialogOpen('pty'), `a done ${origin} item`).toBe(false);
    }
  });

  it('counts an approval item that the user saw or snoozed as open: the dialog still shows in the terminal', () => {
    const item = approval();
    inbox.markSeen(item.id);
    expect(port.dialogOpen('pty'), 'a seen item').toBe(true);
    inbox.snooze(item.id, new Date(Date.now() + 3_600_000).toISOString());
    expect(port.dialogOpen('pty'), 'a snoozed item').toBe(true);
  });

  it('hands the expiry to the reminder', () => {
    const expired = { itemId: 'x' } as HookApproval;
    port.expired(expired, 4);
    expect(post, 'one reminder with the minutes').toHaveBeenCalledWith(expired, 4);
  });
});


it('reads only a well-formed app card revision from the current item', () => {
  const revision = 'a'.repeat(64);
  expect(port.revisionOf('missing'), 'unknown item').toBeUndefined();
  for (const payload of [undefined, null, {}, { appLine: null }, ...[1, 'a'.repeat(63), 'A'.repeat(64)].map(revision => ({ appLine: { revision } })), { appLine: { revision, facts: [], quotes: [] } }]) {
    const { item } = inbox.post({ folderId, kind: 'approval', source: 'app', origin: 'test', message: 'Approval', textAuthor: 'app', ...(payload === undefined ? {} : { payload }) });
    expect(port.revisionOf(item.id), 'only valid revision returned').toBe(payload && typeof payload === 'object' && payload.appLine?.revision === revision ? revision : undefined);
  }
});

it('finds the mapper card for each agent and for an untagged request', () => {
  const tree = new InMemoryTreeService();
  const mapper = new HookItemMapper({ inbox, tree, sessions: { get: () => undefined }, now: () => new Date(), isInView: () => false, notifyNow: () => {} });
  const agents = [undefined, 'a', 'b', 'c'.repeat(101)];
  for (const agentId of agents) {
    mapper.handle('pty', 'PermissionRequest', { tool_name: 'Bash', tool_input: INPUT, ...(agentId === undefined ? {} : { agent_id: agentId }) });
  }
  const ids = agents.map(agentId => port.itemFor('pty', 'Bash', INPUT, agentId));
  expect(ids.every(id => id !== undefined), 'each request has a card').toBe(true);
  expect(new Set(ids).size, 'a card of its own').toBe(agents.length);
});
