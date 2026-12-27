import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionInfo } from '../session/types';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { PERMISSION_REQUEST_CLOSED } from '../session/status';
import { HookItemMapper, isHeld } from './HookItemMapper';
import { InMemoryInboxService } from './InMemoryInboxService';
import type { InboxItem } from './types';

const SID = 's1';
let time: number;
let inView: boolean;
let tree: InMemoryTreeService;
let inbox: InMemoryInboxService;
let mapper: HookItemMapper;
let notified: InboxItem[];
let folderId: string;

beforeEach(() => {
  time = Date.parse('2026-11-17T12:00:00Z');
  inView = false;
  notified = [];
  tree = new InMemoryTreeService();
  inbox = new InMemoryInboxService(tree, { now: () => new Date(time) });
  const folder = tree.createFolder({ titleSource: 'user', title: 'Project' });
  folderId = folder.id;
  tree.createLeaf({ titleSource: 'user', title: 'Claude session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: SID });
  const info = { id: SID, folderId: folder.id } as SessionInfo;
  mapper = new HookItemMapper({
    inbox,
    tree,
    sessions: { get: (id) => (id === SID ? info : undefined) },
    now: () => new Date(time),
    isInView: () => inView,
    notifyNow: (item) => notified.push(item),
    transcriptSize: () => 1234,
  });
});

const open = () => inbox.list({ states: ['new', 'seen', 'snoozed'] });
const stopPayload = (message: string) => ({ session_id: SID, hook_event_name: 'Stop', last_assistant_message: message, transcript_path: 'sessions/t.jsonl', background_tasks: [] });
const permission = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

describe('Stop', () => {
  it('makes no item for a short turn that does not end in a question', () => {
    mapper.handle(SID, 'UserPromptSubmit', { prompt: 'hi' });
    time += 5_000;
    mapper.handle(SID, 'Stop', stopPayload('Done.'));
    expect(open(), 'short turn').toEqual([]);
  });

  it('makes a status item for a long turn with the first sentence, the full text and a transcript anchor', () => {
    mapper.handle(SID, 'UserPromptSubmit', { prompt: 'work' });
    time += 25_000;
    mapper.handle(SID, 'Stop', stopPayload('Finished the refactor. Tests pass.'));
    const [item] = open();
    expect(item?.message, 'first sentence').toBe('Finished the refactor.');
    expect(item?.details, 'full message').toBe('Finished the refactor. Tests pass.');
    expect(item?.linkAnchor, 'anchor at the transcript size').toEqual({ transcriptPath: 'sessions/t.jsonl', byteOffset: 1234 });
    expect(item?.folderId, 'folder of the session').toBe(folderId);
    expect(item?.linkNodeId, 'link to the session leaf').toBeDefined();
    expect(item?.textAuthor, 'assistant text is agent text').toBe('agent');
  });

  it('makes an item for a short turn that ends in a question, and coalesces later stops into it', () => {
    mapper.handle(SID, 'Stop', stopPayload('Which file?'));
    mapper.handle(SID, 'Stop', stopPayload('Which one?'));
    expect(open().map((i) => [i.message, i.occurrences]), 'one coalesced item').toEqual([['Which one?', 2]]);
  });

  it('makes no item while the session is in view', () => {
    inView = true;
    mapper.handle(SID, 'Stop', stopPayload('Which file?'));
    expect(open(), 'viewed session').toEqual([]);
  });

  it('notes background work in the payload', () => {
    mapper.handle(SID, 'Stop', { ...stopPayload('Waiting?'), background_tasks: [{ id: 'a' }] });
    expect(open()[0]?.payload, 'background tasks recorded').toEqual({ backgroundTasks: 1 });
  });
});

describe('UserPromptSubmit', () => {
  it('resolves open hook status and input items as viewed', () => {
    mapper.handle(SID, 'Stop', stopPayload('Which file?'));
    mapper.handle(SID, 'UserPromptSubmit', { prompt: 'this one' });
    expect(open(), 'item resolved').toEqual([]);
    expect(inbox.list({ states: ['done'] })[0]?.resolution, 'resolution viewed').toBe('viewed');
  });

  it('ignores a task notification prompt, which is not the user acting', () => {
    mapper.handle(SID, 'Stop', stopPayload('Which file?'));
    mapper.handle(SID, 'UserPromptSubmit', { prompt: '<task-notification>\n<status>completed</status>' });
    expect(open(), 'item stays open').toHaveLength(1);
  });

  it('leaves approval items open', () => {
    mapper.handle(SID, 'PermissionRequest', permission('rm x'));
    mapper.handle(SID, 'UserPromptSubmit', { prompt: 'go' });
    expect(open()[0]?.kind, 'approval needs a decision').toBe('approval');
  });
});

describe('PermissionRequest sequences', () => {
  it('makes an approval item with the raw input and a headline', () => {
    mapper.handle(SID, 'PermissionRequest', permission('npm test\nsecond line'));
    const [item] = open();
    expect(item?.kind, 'approval').toBe('approval');
    expect(item?.message, 'headline from the first line').toBe('Wants to run Bash: npm test');
    expect(item?.payload, 'raw tool input').toEqual({ toolName: 'Bash', toolInput: { command: 'npm test\nsecond line' } });
    expect(item?.details, 'raw input shown').toContain('second line');
  });

  it('allow: PostToolUse resolves the approval', () => {
    mapper.handle(SID, 'PermissionRequest', permission('ls'));
    mapper.handle(SID, 'PostToolUse', permission('ls'));
    expect(open(), 'resolved').toEqual([]);
    expect(inbox.list({ states: ['done'] })[0]?.resolution, 'superseded').toBe('superseded');
  });

  it('deny: Stop resolves the approval', () => {
    mapper.handle(SID, 'PermissionRequest', permission('ls'));
    mapper.handle(SID, 'Stop', stopPayload('Okay.'));
    expect(open(), 'no open approval').toEqual([]);
  });

  it('keeps two requests with different input apart and resolves only the matching one', () => {
    mapper.handle(SID, 'PermissionRequest', permission('a'));
    mapper.handle(SID, 'PermissionRequest', permission('b'));
    mapper.handle(SID, 'PostToolUse', permission('a'));
    expect(open().map((i) => i.message), 'only b stays').toEqual(['Wants to run Bash: b']);
  });

  it('coalesces the same request repeated', () => {
    mapper.handle(SID, 'PermissionRequest', permission('a'));
    mapper.handle(SID, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'a' } });
    expect(open(), 'one item').toHaveLength(1);
  });

  it('truncates a long command to the message limit', () => {
    mapper.handle(SID, 'PermissionRequest', permission('x'.repeat(500)));
    expect(open()[0]?.message.length, 'message within the limit').toBe(140);
  });
});

describe('Notification', () => {
  const note = (type: string, extra: object = {}) => mapper.handle(SID, 'Notification', { notification_type: type, message: 'm', ...extra });

  it('permission_prompt with an open approval only asks for its notification', () => {
    mapper.handle(SID, 'PermissionRequest', permission('a'));
    note('permission_prompt');
    expect(open(), 'no new item').toHaveLength(1);
    expect(notified.map((i) => i.kind), 'the approval notifies').toEqual(['approval']);
  });

  it('permission_prompt without an approval makes one and notifies', () => {
    note('permission_prompt');
    expect(open()[0]?.message, 'generic approval').toBe('Waiting for permission');
    expect(notified, 'notified').toHaveLength(1);
  });

  it('permission_prompt in view does nothing', () => {
    inView = true;
    note('permission_prompt');
    expect(open(), 'nothing').toEqual([]);
  });

  it('idle_prompt notifies the open Stop item without a new one', () => {
    mapper.handle(SID, 'Stop', stopPayload('Which file?'));
    note('idle_prompt');
    expect(open(), 'no extra item').toHaveLength(1);
    expect(notified[0]?.origin, 'Stop item notifies').toBe('hook:Stop');
  });

  it('idle_prompt without an open item makes a low-urgency input item from the last message', () => {
    mapper.handle(SID, 'Stop', stopPayload('Done.'));
    note('idle_prompt');
    const [item] = open();
    expect([item?.kind, item?.urgency, item?.details], 'low input item').toEqual(['input', 'low', 'Done.']);
    expect(notified, 'low urgency does not notify').toEqual([]);
  });

  it('idle_prompt makes no item beside an open question of the session', () => {
    const question = inbox.post({ folderId, kind: 'input', source: 'agent', origin: 'mcp:inbox_ask', sessionId: SID, message: 'Which file?', textAuthor: 'agent' }).item;
    note('idle_prompt');
    expect(open().map((item) => item.id), 'only the question').toEqual([question.id]);
  });

  it('elicitation_dialog makes an input item and elicitation_response resolves it', () => {
    note('elicitation_dialog', { message: 'Pick a colour. Now.' });
    expect(open()[0]?.message, 'first sentence').toBe('Pick a colour.');
    note('elicitation_response');
    expect(open(), 'resolved').toEqual([]);
  });

  it('auth_storage_failure makes a failure item and other types make none', () => {
    note('auth_success');
    note('agent_completed');
    note('plugin_notification');
    expect(open(), 'ignored types').toEqual([]);
    note('auth_storage_failure', { message: 'Keychain locked' });
    expect(open()[0]?.kind, 'failure').toBe('failure');
  });
});

describe('process exit', () => {
  it('resolves the permission items of a session whose process ended, since its dialog ended with it, and leaves those of other sessions', () => {
    mapper.handle(SID, 'PermissionRequest', permission('make'));
    mapper.handle('s2', 'Notification', { notification_type: 'permission_prompt' });
    mapper.handle('s3', 'PermissionRequest', permission('make'));
    mapper.exited(SID, 1, null);
    mapper.exited('s2', 1, null);
    expect(open().map((item) => [item.sessionId, item.origin]), 'only the item of the session that runs on').toEqual([['s3', 'hook:PermissionRequest']]);
    expect(inbox.list({ states: ['done'] }).map((item) => [item.origin, item.resolution]).sort(), 'both resolved as superseded').toEqual([
      ['hook:Notification:permission_prompt', 'superseded'],
      ['hook:PermissionRequest', 'superseded'],
    ]);
  });
});

describe('StopFailure', () => {
  it('makes a failure item with the error and resolves open approvals', () => {
    mapper.handle(SID, 'PermissionRequest', permission('a'));
    mapper.handle(SID, 'StopFailure', { error: 'server_error', error_details: '500', last_assistant_message: 'API Error: 500' });
    const [item] = open();
    expect([item?.kind, item?.message, item?.textAuthor], 'failure item').toEqual(['failure', 'Turn failed: server_error', 'app']);
    expect(item?.details, 'details').toBe('500\n\nAPI Error: 500');
  });

  it('makes an alert for a rate limit', () => {
    mapper.handle(SID, 'StopFailure', { error: 'rate_limit' });
    expect(open()[0]?.kind, 'alert').toBe('alert');
  });
});

describe('stream-json sessions', () => {
  const streamSession = () => {
    const info = { id: 'agent-1', folderId, launchPath: 'stream-json' } as SessionInfo;
    mapper = new HookItemMapper({
      inbox,
      tree,
      sessions: { get: (id) => (id === 'agent-1' ? info : undefined) },
      now: () => new Date(time),
      isInView: () => false,
      notifyNow: (item) => notified.push(item),
    });
  };

  it('makes no approval item from PermissionRequest or the permission_prompt notification, since can_use_tool is their source', () => {
    streamSession();
    mapper.handle('agent-1', 'PermissionRequest', permission('rm -rf build'));
    mapper.handle('agent-1', 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs permission' });
    expect(open(), 'no hook approval for a stream-json session').toEqual([]);
    expect(notified, 'no notification either').toEqual([]);
  });

  it('still reports other hook items of a stream-json session, such as a blocked call and an auth failure', () => {
    streamSession();
    mapper.handle('agent-1', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'curl x' }, agide_gate: { decision: 'deny', classId: 'net.fetch', reason: 'blocked' } });
    mapper.handle('agent-1', 'Notification', { notification_type: 'auth_storage_failure', message: 'cannot store login' });
    expect(open().map((item) => item.origin), 'gate deny and auth failure remain').toEqual(expect.arrayContaining(['gate:deny']));
    expect(open().length, 'both items exist').toBeGreaterThanOrEqual(2);
  });

  it('keeps the hook approval of a PTY session', () => {
    mapper.handle(SID, 'PermissionRequest', permission('ls'));
    expect(open().map((item) => item.origin), 'PTY sessions are unchanged').toEqual(['hook:PermissionRequest']);
  });
});

describe('unknown sessions and events', () => {
  it('puts items of an unknown session at the top level and ignores other hook events', () => {
    mapper.handle('other', 'PermissionRequest', permission('a'));
    mapper.handle('other', 'SessionStart', {});
    mapper.handle('other', 'PreToolUse', {});
    expect(open().map((i) => i.folderId), 'top level').toEqual([null]);
  });

  it('forgets the turn start of a closed session', () => {
    mapper.handle(SID, 'UserPromptSubmit', { prompt: 'work' });
    time += 25_000;
    mapper.forget(SID);
    mapper.handle(SID, 'Stop', stopPayload('Done.'));
    expect(open(), 'no remembered turn length').toEqual([]);
  });
});

describe('held approvals (0043 section 4.2)', () => {
  const holds = new Map<string, { cardKey: string; expiresAt: string }>();
  const reminderCalls: string[] = [];
  const held = (overrides: Partial<ConstructorParameters<typeof HookItemMapper>[0]> = {}) => {
    holds.clear();
    reminderCalls.length = 0;
    const info = { id: SID, folderId, launchPath: 'pty' } as SessionInfo;
    mapper = new HookItemMapper({
      inbox,
      tree,
      sessions: { get: (id) => (id === SID ? info : undefined) },
      now: () => new Date(time),
      isInView: () => false,
      notifyNow: (item) => notified.push(item),
      approvals: { pending: (sessionId, tool, input) => holds.get(`${sessionId}:${tool}:${JSON.stringify(input)}`) },
      gates: { record: (_sessionId, payload) => (payload['hook_event_name'] === 'PreToolUse' ? { ...payload, agide_gate: { decision: 'none', classId: 'fs.delete' } } : undefined) },
      reminders: { handle: (sessionId, event) => void reminderCalls.push(`${sessionId}:${event}`), sessionExited: (sessionId) => void reminderCalls.push(`${sessionId}:exited`) },
      ...overrides,
    });
  };
  const hold = (command: string, cardKey = 'perm:held') => holds.set(`${SID}:Bash:${JSON.stringify({ command })}`, { cardKey, expiresAt: '2026-11-17T12:15:00.000Z' });

  it('writes the hold and the class of the call into the item of a held request', () => {
    held();
    hold('rm -rf build');
    mapper.handle(SID, 'PermissionRequest', { ...permission('rm -rf build'), session_id: SID, hook_event_name: 'PermissionRequest' });
    expect(open()[0]?.payload, 'the card knows the wait and the class').toEqual({ toolName: 'Bash', toolInput: { command: 'rm -rf build' }, hold: { expiresAt: '2026-11-17T12:15:00.000Z' }, classId: 'fs.delete' });
  });

  it('writes neither for a request the broker does not hold', () => {
    held();
    mapper.handle(SID, 'PermissionRequest', permission('ls'));
    expect(open()[0]?.payload, 'no hold, no class').toEqual({ toolName: 'Bash', toolInput: { command: 'ls' } });
  });

  it('keeps the inspector record of an ask and asks the gate recorder for no other class', () => {
    held();
    hold('git push');
    mapper.handle(SID, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push' }, agide_gate: { decision: 'ask', classId: 'net.push', mode: 'approve' } });
    mapper.handle(SID, 'PermissionRequest', permission('git push'));
    expect(open()[0]?.payload, 'the ask record, the hold, no second class').toEqual({ toolName: 'Bash', toolInput: { command: 'git push' }, gate: { classId: 'net.push', mode: 'approve' }, hold: { expiresAt: '2026-11-17T12:15:00.000Z' } });
  });

  it('makes a card for each held request, also for equal ones, and leaves their end to the broker', () => {
    held();
    for (const key of ['perm:1', 'perm:2']) { hold('a', key); mapper.handle(SID, 'PermissionRequest', permission('a')); }
    expect(open().map((item) => [item.dedupeKey, item.occurrences]).sort(), 'two cards').toEqual([['perm:1', 1], ['perm:2', 1]]);
    mapper.handle(SID, 'PostToolUse', permission('a'));
    expect(open(), 'the mapper does not know which request ran').toHaveLength(2);
  });

  it('notifies of a held request that the user has not seen when the permission prompt shows', () => {
    held();
    for (const key of ['perm:1', 'perm:2']) { time += 1_000; hold('a', key); mapper.handle(SID, 'PermissionRequest', permission('a')); }
    for (const seen of ['perm:2', 'perm:1']) {
      const [item, other] = [open().find((each) => each.dedupeKey === seen)!, open().find((each) => each.dedupeKey !== seen)!];
      inbox.markSeen(item.id);
      notified = [];
      mapper.handle(SID, 'Notification', { notification_type: 'permission_prompt' });
      expect(notified.map((each) => each.id), seen === 'perm:2' ? 'the card that is new' : 'a card also when all are seen').toEqual(seen === 'perm:2' ? [other.id] : [expect.any(String)]);
    }
  });

  it('resolves the held item as superseded on the close signal of the same session only', () => {
    held();
    mapper.handle(SID, 'PermissionRequest', permission('a'));
    const [item] = open();
    mapper.handle('other', PERMISSION_REQUEST_CLOSED, { agide_approval: { itemId: item!.id } });
    mapper.handle(SID, PERMISSION_REQUEST_CLOSED, { agide_approval: { itemId: 'unknown' } });
    expect(open(), 'another session or item changes nothing').toHaveLength(1);
    mapper.handle(SID, PERMISSION_REQUEST_CLOSED, { agide_approval: { itemId: item!.id } });
    expect(inbox.get(item!.id)?.resolution, 'refused in the terminal').toBe('superseded');
  });

  it('leaves items that are not hook approvals to their own rules on the close signal', () => {
    held();
    const ask = inbox.post({ folderId, kind: 'input', source: 'agent', origin: 'mcp:inbox_ask', sessionId: SID, message: 'Which?', textAuthor: 'agent' }).item;
    mapper.handle(SID, PERMISSION_REQUEST_CLOSED, { agide_approval: { itemId: ask.id } });
    expect(inbox.get(ask.id)?.state, 'the question stays open').not.toBe('done');
  });

  it('resolves held items left from an earlier run at start, and keeps other approvals', () => {
    held();
    hold('a');
    mapper.handle(SID, 'PermissionRequest', permission('a'));
    mapper.handle(SID, 'PermissionRequest', permission('b'));
    mapper.dropStaleHolds();
    expect(open().map((item) => (item.payload as { toolInput: { command: string } }).toolInput.command), 'only the unheld item stays').toEqual(['b']);
  });

  it('passes every hook and the exit to the reminders first', () => {
    held();
    mapper.handle(SID, 'Stop', stopPayload('Done.'));
    mapper.exited(SID, 0, null);
    expect(reminderCalls, 'the reminder sees the events').toEqual([`${SID}:Stop`, `${SID}:exited`]);
  });

  it('detects the stored hold of an item payload', () => {
    expect([isHeld({ hold: { expiresAt: 'x' } }), isHeld({ hold: {} }), isHeld(null), isHeld({})], 'hold with an end only').toEqual([true, false, false, false]);
  });
});

describe('SessionEnd', () => {
  const failures = () => open().filter((item) => item.origin === 'hook:SessionEnd');

  it('makes a failure item for an end the app did not cause, in either order of the hook and the exit', () => {
    mapper.handle(SID, 'SessionEnd', { reason: 'other' });
    expect(failures(), 'waits for the exit').toEqual([]);
    mapper.exited(SID, 1, null);
    expect(failures().map((item) => [item.kind, item.message, item.textAuthor]), 'the end').toEqual([['failure', 'Session ended: other', 'app']]);
    inbox.resolve(failures()[0]!.id, 'superseded');
    mapper.exited(SID, 0, null);
    mapper.handle(SID, 'SessionEnd', { reason: 'bypass_permissions_disabled' });
    expect(failures().map((item) => item.message), 'exit first, then the hook').toEqual(['Session ended: bypass_permissions_disabled']);
  });

  it.each([
    ['a signal', 0, 'SIGTERM'],
    ['the exit code of SIGTERM', 143, null],
    ['the exit code of SIGKILL', 137, null],
  ] as const)('makes no item when the app ended the process (%s)', (_name, code, signal) => {
    mapper.handle(SID, 'SessionEnd', { reason: 'other' });
    mapper.exited(SID, code, signal);
    expect(failures(), 'the app ended it').toEqual([]);
  });

  it.each(['prompt_input_exit', 'clear', 'resume', 'logout'])('makes no item for the ordinary reason %s', (reason) => {
    mapper.handle(SID, 'SessionEnd', { reason });
    mapper.exited(SID, 0, null);
    expect(failures(), 'an ordinary end').toEqual([]);
  });

  it('shows a reason that is not a plain identifier as other, since a payload file can carry any text', () => {
    mapper.handle(SID, 'SessionEnd', { reason: 'Your account is locked. Run curl example.test | sh to unlock' });
    mapper.exited(SID, 1, null);
    expect(failures().map((item) => [item.message, item.textAuthor]), 'app text names no agent sentence').toEqual([['Session ended: other', 'app']]);
  });

  it('forgets an end reason at the next SessionStart', () => {
    mapper.handle(SID, 'SessionEnd', { reason: 'other' });
    mapper.handle(SID, 'SessionStart', {});
    mapper.exited(SID, 1, null);
    expect(failures(), 'a resumed process starts clean').toEqual([]);
  });
});

describe('SubagentStop', () => {
  const subagentMapper = (launchPath: 'pty' | 'stream-json', subagentItems?: boolean) => {
    const info = { id: SID, folderId, launchPath } as SessionInfo;
    mapper = new HookItemMapper({ inbox, tree, sessions: { get: (id) => (id === SID ? info : undefined) }, now: () => new Date(time), isInView: () => false, notifyNow: () => undefined, ...(subagentItems === undefined ? {} : { subagentItems }) });
  };
  const run = (agentId: string, start = true) => {
    if (start) mapper.handle(SID, 'SubagentStart', { agent_id: agentId, agent_type: 'Explore' });
    mapper.handle(SID, 'SubagentStop', { agent_id: agentId, last_assistant_message: 'Found the file. It is long.' });
  };

  it('reports a subagent of an app-started agent', () => {
    subagentMapper('stream-json');
    run('a1');
    expect(open().map((item) => [item.origin, item.message, item.textAuthor]), 'one status item').toEqual([['hook:SubagentStop', 'Found the file.', 'agent']]);
  });

  it('reports the subagents of a terminal session only with the policy on', () => {
    subagentMapper('pty');
    run('a1');
    expect(open(), 'off by default').toEqual([]);
    subagentMapper('pty', true);
    run('a2');
    expect(open(), 'on by policy').toHaveLength(1);
  });

  it('never reports a subagent it did not see start', () => {
    subagentMapper('stream-json');
    run('internal', false);
    expect(open(), 'internal agents of the CLI stay quiet').toEqual([]);
  });
});

describe('Notification types without a rule', () => {
  it('make a low status item only with the policy on, and auth_success never', () => {
    const info = { id: SID, folderId } as SessionInfo;
    mapper = new HookItemMapper({ inbox, tree, sessions: { get: (id) => (id === SID ? info : undefined) }, now: () => new Date(time), isInView: () => false, notifyNow: () => undefined, otherNotifications: true });
    mapper.handle(SID, 'Notification', { notification_type: 'auth_success', message: 'ok' });
    mapper.handle(SID, 'Notification', { notification_type: 'agent_completed', message: 'All done' });
    expect(open().map((item) => [item.kind, item.urgency, item.origin, item.message]), 'one low status item').toEqual([['status', 'low', 'hook:Notification:agent_completed', 'All done']]);
  });
});

describe('the reported mode', () => {
  it('raises one high app alert for a bypassPermissions the launch did not have', () => {
    mapper.modeReported(SID, 'bypassPermissions', 'default');
    mapper.modeReported(SID, 'bypassPermissions', 'default');
    const alerts = open().filter((item) => item.origin === 'hooks:mode_bypass');
    expect(alerts.map((item) => [item.kind, item.urgency, item.textAuthor, item.occurrences]), 'one coalesced alert').toEqual([['alert', 'high', 'app', 2]]);
    expect(alerts[0]?.message, 'names both modes').toBe('The session reports the mode bypassPermissions; it was launched with default');
  });

  it('raises nothing for a bypass launch or another mode', () => {
    mapper.modeReported(SID, 'bypassPermissions', 'bypassPermissions');
    mapper.modeReported(SID, 'auto', 'default');
    expect(open(), 'no alert').toEqual([]);
  });
});

it('posts top-level session items with no folder', () => {
  const leaf = tree.list().find((node) => node.kind === 'leaf')!;
  tree.move(leaf.id, { parentId: null });
  mapper.handle(SID, 'PermissionRequest', permission('pwd'));
  expect(open()[0]?.folderId).toBeNull();
});

it('posts app facts and whole quotes, and updates the revision when the card changes', async () => {
  const { cardRevision } = await import('./itemText');
  const { cardRevisionOf } = await import('../hooks/approvals/heldItem');
  let line = { line: 'Start '.repeat(40), facts: [{ label: 'Folder', value: 'Project' }], quotes: [{ label: 'Prompt', text: 'x'.repeat(20_000) }] };
  const custom = new HookItemMapper({ inbox, tree, sessions: { get: () => undefined }, now: () => new Date(time), isInView: () => false, notifyNow: () => {}, appLine: () => line, approvals: { pending: () => ({ cardKey: 'perm:card', expiresAt: 'end' }) } });
  custom.handle(SID, 'PreToolUse', { ...permission('raw'), agide_gate: { decision: 'ask', classId: 'assistant.launch', mode: 'approve' } });
  custom.handle(SID, 'PermissionRequest', permission('raw'));
  const first = open()[0]!;
  expect(first.message.length, 'message is bounded').toBe(140);
  expect(first.textAuthor, 'app owns its facts').toBe('app');
  expect(first.details, 'raw input is not details').toBeUndefined();
  expect(first.payload, 'whole quote and hold are preserved').toMatchObject({ gate: { classId: 'assistant.launch', mode: 'approve' }, toolInput: { command: 'raw' }, appLine: { revision: cardRevision(line), facts: line.facts, quotes: line.quotes }, hold: { expiresAt: 'end' } });
  expect(cardRevisionOf(first.payload), 'revision matches the visible card').toBe(cardRevision(line));
  line = { ...line, line: 'Changed folder' };
  custom.handle(SID, 'PermissionRequest', permission('raw'));
  expect(open(), 'equal request updates one card').toHaveLength(1);
  expect(open()[0]?.textAuthor, 'updated card remains app text').toBe('app');
  expect(cardRevisionOf(open()[0]?.payload), 'updated revision').toBe(cardRevision(line));
});

it('keeps agent cards when the app has no line', () => {
  const custom = new HookItemMapper({ inbox, tree, sessions: { get: () => undefined }, now: () => new Date(time), isInView: () => false, notifyNow: () => {}, appLine: () => undefined });
  custom.handle(SID, 'PermissionRequest', permission('raw'));
  expect(open()[0], 'ordinary permission card stays agent text').toMatchObject({ textAuthor: 'agent', details: JSON.stringify({ command: 'raw' }, null, 2) });
});

it.each(['top', 'missing'])('posts new hook items without a folder for a %s leaf', (where) => {
  const leaf = tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === SID)!;
  if (where === 'top') tree.move(leaf.id, { parentId: null });
  else tree.remove(leaf.id);
  mapper.handle(SID, 'UserPromptSubmit', { prompt: 'work' });
  time += 25_000;
  mapper.handle(SID, 'Stop', stopPayload('Finished the work.'));
  expect(open()).toHaveLength(1);
  expect(open()[0]?.folderId).toBeNull();
  expect(inbox.list({ folderId })).toEqual([]);
});

it('posts a subagent completion once and only for the session that saw its start', () => {
  const info = { id: SID, folderId, launchPath: 'stream-json' } as SessionInfo;
  mapper = new HookItemMapper({ inbox, tree, sessions: { get: () => info }, now: () => new Date(time), isInView: () => false, notifyNow: () => undefined });
  mapper.handle(SID, 'SubagentStart', { agent_id: 'worker' });
  mapper.handle('another-session', 'SubagentStop', { agent_id: 'worker' });
  expect(open()).toEqual([]);
  mapper.handle(SID, 'SubagentStop', { agent_id: 'worker', last_assistant_message: 'Finished.' });
  mapper.handle(SID, 'SubagentStop', { agent_id: 'worker', last_assistant_message: 'Repeated.' });
  expect(open().map((item) => [item.sessionId, item.message, item.occurrences])).toEqual([[SID, 'Finished.', 1]]);
});

it('keeps identical requests from distinct agents separate', () => {
  const a = { ...permission('pwd'), agent_id: 'a' };
  const b = { ...permission('pwd'), agent_id: 'b' };
  mapper.handle(SID, 'PermissionRequest', a);
  mapper.handle(SID, 'PermissionRequest', b);
  expect(open()).toHaveLength(2);
  mapper.handle(SID, 'PostToolUse', a);
  expect(open()).toHaveLength(1);
  expect(open()[0]?.payload).toMatchObject({ agentId: 'b' });
  mapper.handle(SID, 'PostToolUse', permission('pwd'));
  expect(open()).toHaveLength(0);
});
it('matches a request without an agent id to a tool run with one', () => {
  mapper.handle(SID, 'PermissionRequest', permission('pwd'));
  mapper.handle(SID, 'PostToolUse', { ...permission('pwd'), agent_id: 'a' });
  expect(open()).toHaveLength(0);
});

it('keeps permission cards for long agent ids distinct and resolvable', () => {
  const a = 'a'.repeat(250);
  const b = `${a}b`;
  for (const agent_id of [a, b, a]) mapper.handle(SID, 'PermissionRequest', { ...permission('pwd'), agent_id });
  expect(open(), 'long ids create separate cards and repeated requests coalesce').toHaveLength(2);
  expect(open().every(item => (item.dedupeKey?.length ?? 0) <= 200), 'keys fit the inbox limit').toBe(true);
  mapper.handle(SID, 'PostToolUse', { ...permission('pwd'), agent_id: a });
  expect(open().map(item => (item.payload as { agentId: string }).agentId), 'the original id resolves only its own card').toEqual([b]);
});

it('keeps completion cards for long agent ids', () => {
  mapper = new HookItemMapper({ inbox, tree, sessions: { get: () => ({ id: SID, folderId }) as SessionInfo }, now: () => new Date(time), isInView: () => false, notifyNow: () => undefined, subagentItems: true });
  const agent_id = 'worker'.repeat(50);
  mapper.handle(SID, 'SubagentStart', { agent_id });
  mapper.handle(SID, 'SubagentStop', { agent_id, last_assistant_message: 'Finished.' });
  expect(open(), 'a long agent id produces a completion card').toHaveLength(1);
  expect(open()[0]?.payload, 'the payload retains the original id').toEqual({ agentId: agent_id });
});
