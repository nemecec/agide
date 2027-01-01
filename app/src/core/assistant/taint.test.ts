import { expect, it, onTestFinished } from 'vitest';
import { inboxSummary, nodeView } from './projection';
import { TAINT, leaksOf, taintRig, preferenceNotice, noticeSource } from './testing/taint';

it('keeps every marked channel out of the node and inbox projections', async () => {
  const rig = await taintRig();
  onTestFinished(() => rig.dispose());
  for (const [channel, raw] of rig.channels) expect(leaksOf(await raw()), `${channel} carries its marker`).not.toEqual([]);
  for (const node of rig.tree.list()) expect(leaksOf(nodeView(node, rig.facts)), `node ${node.id} (${node.title})`).toEqual([]);
  for (const item of rig.inbox.list()) expect(leaksOf(inboxSummary([item])), `inbox ${item.origin}`).toEqual([]);
  expect(leaksOf(inboxSummary(rig.inbox.list())), 'whole inbox').toEqual([]);
});

it('refuses moves, removals and task conversions without changing the tree, tasks or reminders', async () => {
  const r = await taintRig();
  onTestFinished(() => r.dispose());
  const snapshot = () => ({ tree: r.tree.list(), tasks: r.tasks.listTasks(), reminders: r.tasks.listSchedules(), note: r.notes.read(r.preferences.id, {}, { kind: 'ui' }) });
  const before = snapshot();
  const operations: [string, string, unknown][] = [
    ['task folder into Assistant', 'ui_move_node', { nodeId: r.taskFolders[0], parentId: r.assistantFolder.id }],
    ['Assistant under agent scope', 'ui_move_node', { nodeId: r.assistantFolder.id, parentId: r.folder.id }],
    ['assistant leaf out', 'ui_move_node', { nodeId: r.assistantLeaf.id, parentId: r.folder.id }],
    ...[r.assistantFolder.id, r.assistantLeaf.id, r.preferences.nodeId].map(id => [`remove ${id}`, 'ui_remove_node', { nodeId: id }] as [string, string, unknown]),
    ['task row into Assistant', 'task_move', { taskId: r.dueTask.id, folderId: r.assistantFolder.id }],
  ];
  for (const caller of [{ kind: 'ui' } as const, r.agent]) {
    for (const [name, command, input] of operations) {
      const result = await r.commands.invoke(command, input, caller);
      expect(result.ok, `${caller.kind}: ${name}`).toBe(false);
      if (!result.ok) expect(['refused', 'out_of_scope'], `${name} refusal`).toContain(result.error.code);
      expect(snapshot(), name).toEqual(before);
    }
  }
  const result = await r.commands.invoke('note_make_task', { noteId: r.preferences.id, line: 1, expectedRevision: r.preferences.revision }, { kind: 'ui' });
  expect(result, 'disk task conversion refused').toMatchObject({ ok: false, error: { code: 'refused' } });
  expect(snapshot(), 'note task refusal').toEqual(before);
});


it('keeps disk text and service errors out of commands, handover and notices until confirmation', async () => {
  const r = await taintRig();
  try {
    for (const command of ['assistant_tree', 'assistant_context', 'assistant_inbox', 'assistant_preferences']) {
      const answer = await r.commands.invoke(command, {}, r.assistantCaller);
      expect(answer.ok, `${command} succeeds`).toBe(true);
      expect(leaksOf(answer), `${command} hides every untrusted channel`).toEqual([]);
    }
    expect(leaksOf(r.handover()), 'handover excludes disk preferences').toEqual([]);
    r.reads.facts = async () => { throw new Error(TAINT); };
    const failed = await r.commands.invoke('assistant_tree', {}, r.assistantCaller);
    expect(failed, 'service errors have fixed text').toMatchObject({ ok: false, error: { code: 'failed' } });
    expect(leaksOf(failed), 'service error hidden').toEqual([]);
    expect(String(r.errors.at(-1)), 'service error logged').toContain(TAINT);
    expect(r.trusted.confirm(r.preferences.id, r.preferences.revision), 'explicit confirmation accepts revision').toBe(true);
    expect(r.handover(), 'confirmed preferences are instructions').toContain(TAINT);
    expect(r.noticeTexts, 'notice contains app text alone').toEqual([preferenceNotice]);
    expect(leaksOf(r.noticeTexts), 'notice excludes preference text').toEqual([]);
  } finally { r.dispose(); }
});

it('uses the product notice in both delivery lines and refuses marked messages and replies', async () => {
  const r = await taintRig();
  onTestFinished(() => r.dispose());
  expect(noticeSource, 'notice and context share the product text').toContain('noticeLine: text, contextLine: text');
  expect([...r.failures.keys()], 'all failing task boundaries exercised').toEqual(['gh stderr', 'git stderr', 'session error']);
  for (const sender of ['task-child', 'swarm-child']) {
    expect(() => r.messages.send(r.as(sender), { to: { session: 'assistant-session' }, subject: TAINT, body: TAINT }), `${sender} cannot send to assistant`).toThrow(expect.objectContaining({ code: 'out_of_scope' }));
  }
  expect(() => r.messages.send(r.as('task-child'), { to: { replyTo: r.prior.messageId }, subject: TAINT, body: TAINT }), 'reply cannot reach assistant').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
  expect(await r.messages.read(r.as('assistant-session'), { limit: 20, waitSeconds: 0 }), 'assistant receives no message').toEqual([]);
});

it('keeps launch results and errors, organise titles and activity handover out of assistant answers', async () => {
  const r = await taintRig(); onTestFinished(() => r.dispose());
  for (const fail of [false, true]) {
    r.startResult.fail = fail;
    for (const launch of [
      { kind: 'task', source: TAINT, parentFolderId: r.folder.id },
      { kind: 'swarm', parentFolderId: r.folder.id, definition: { version: 1, goal: TAINT, budget: { usdTotal: 7 }, agents: [{ name: 'worker', prompt: TAINT, workspace: 'scratch' }] } },
    ]) {
      const answer = await r.commands.invoke('assistant_launch', { launch }, r.assistantCaller);
      expect(answer, 'launch handler ran').toMatchObject({ ok: true, value: { status: fail ? 'failed' : 'started' } });
      expect(leaksOf(answer), 'launch answer contains only ids and codes').toEqual([]);
    }
  }
  expect(leaksOf(r.audit.list({ limit: 100 })), 'launch activity excludes agent folder titles').toEqual([]);
  const answer = await r.commands.invoke('assistant_organise', { ops: [{ op: 'create_folder', parentId: null, title: TAINT }, { op: 'rename', nodeId: '$0', title: TAINT + ' renamed' }] }, r.assistantCaller);
  expect(answer, 'organise completed').toMatchObject({ value: { status: 'done' } });
  expect(leaksOf(answer), 'organise answers contain no title').toEqual([]);
  expect(r.audit.handoverRows().filter(row => row.command === 'assistant_organise'), 'create and rename both recorded').toHaveLength(2);
  expect(leaksOf(r.handover()), 'activity handover has no model words').toEqual([]);
  expect(leaksOf(r.noticeTexts), 'no marked notices').toEqual([]);
  expect(JSON.stringify(r.audit.list({ limit: 100 })), 'user activity may show assistant title').toContain(TAINT);
});

it('keeps outside text out of every own-folder command answer and its handover', async () => {
  const r = await taintRig(); onTestFinished(() => r.dispose());
  const task = await r.call<{ id: string }>('task_create', { title: 'Todo' }, r.assistantCaller);
  const reminder = await r.call<{ id: string }>('reminder_create', { title: 'Reminder', dtstart: `${new Date().getUTCFullYear() + 2}-01-01T10:00`, tzid: 'UTC' }, r.assistantCaller);
  for (const [id, input] of [
    ['task_list', {}], ['task_update', { taskId: task.id, state: 'done' }], ['reminder_list', {}],
    ['reminder_update', { reminderId: reminder.id, title: 'Updated' }], ['reminder_set_enabled', { reminderId: reminder.id, enabled: false }],
    ['inbox_post', { message: 'A message' }],
  ] as const) {
    const answer = await r.commands.invoke(id, input, r.assistantCaller);
    expect(answer.ok, `${id} succeeds`).toBe(true); expect(leaksOf(answer), `${id} excludes outside text`).toEqual([]);
  }
  expect(leaksOf([task, reminder, r.handover(), r.noticeTexts]), 'create results, handover and notices exclude outside text').toEqual([]);
});

it('keeps marked text out of event facts, digest, handover and wake lines', async () => {
  const r = await taintRig(); onTestFinished(() => r.dispose());
  const session = await r.sessions.create({ id: 'assistant-session', folderId: r.assistantFolder.id, cwd: '/test', title: TAINT });
  r.events.onEvent({ type: 'session.created', session });
  const other = await r.sessions.create({ folderId: r.folder.id, cwd: '/test', title: TAINT });
  r.events.onEvent({ type: 'session.exited', session: other, exitCode: 0, signal: null });
  r.events.onEvent({ type: 'tasks.started', record: { folderId: r.folder.id, sessionId: other.id, sourceKind: 'prompt', sourceRef: TAINT } as never });
  r.events.onEvent({ type: 'tasks.started', record: { folderId: r.folder.id, sessionId: other.id, sourceKind: 'jira', sourceRef: TAINT } as never });
  r.events.onEvent({ type: 'swarm.changed', swarmId: 'swarm', state: 'done' });
  r.events.onEvent({ type: 'review.changed', changesetId: 'change', swarmId: 'swarm', agent: TAINT, state: 'awaiting_human', rung: 1 } as never);
  r.events.onEvent({ type: 'proposal.changed', proposalId: 'proposal', kind: 'cleanup', origin: 'janitor', state: 'pending' });
  r.events.onEvent({ type: 'proposal.changed', proposalId: 'suggestion', kind: 'suggestion', origin: 'assistant', state: 'performed' });
  r.events.onEvent({ type: 'reader.done', runId: 'reader', state: 'done' });
  for (const command of ['assistant_events', 'assistant_digest']) {
    const result = await r.commands.invoke(command, {}, r.assistantCaller);
    expect(result.ok, 'facts read succeeds').toBe(true); expect(leaksOf(result), 'facts contain no marked text').toEqual([]);
  }
  expect(leaksOf(r.handover()), 'digest handover contains no marked text').toEqual([]);
  r.estimate.costUsd = 4; r.events.check();
  const budgetItems = r.inbox.list().filter(item => item.origin === 'assistant:budget');
  expect(budgetItems, 'estimate status item exercised').toHaveLength(1);
  expect(leaksOf(budgetItems), 'estimate status contains no marked text').toEqual([]);
  expect(r.noticeTexts.length, 'wake lines exercised').toBeGreaterThan(0);
  expect(leaksOf(r.noticeTexts), 'wake lines contain no marked text').toEqual([]);
});
