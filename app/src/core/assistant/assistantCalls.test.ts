import { randomUUID } from 'node:crypto';
import { InMemoryMessageService } from '../coord/InMemoryMessageService';
import { FakeClock, FakeCoordWorld } from '../coord/fakes';
import { DEFAULT_COORD_SETTINGS } from '../coord/settings';
import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { registerCoordCommands } from '../coord/commands';
import { createMessageHandlers } from '../coord/messages/createMessageHandlers';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../commands/CommandRegistry';
import { CommandError, inToolSet } from '../commands/types';
import { notBuiltHandlers } from '../commands/commandTable';
import { openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { SqliteTaskStore } from '../inbox/SqliteTaskStore';
import { ItemContext } from '../inbox/ItemContext';
import { ViewTracker } from '../inbox/ViewTracker';
import { registerTaskCommands } from '../inbox/taskCommands';
import { registerInboxCommands } from '../inbox/inboxCommands';
import { AssistantRegistry } from './registry';
import { SqliteAuditStore } from './auditStore';
import { assistantCalls, ASSISTANT_COMMANDS, ASSISTANT_READS, OWN_FOLDER_COMMANDS, ASSISTANT_CALL_FAILED, registerAssistantCommands } from './commands';
function rig() {
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db); const inbox = new SqliteInboxService(db, tree); const views = new ViewTracker(inbox);
  const folder = tree.createFolder({ title: 'Assistant', titleSource: 'app' }); const other = tree.createFolder({ title: 'Other', titleSource: 'user' });
  const registry = new AssistantRegistry({ db, tree }); registry.begin('current', folder.id);
  const audit = new SqliteAuditStore(db); const commands = new CommandRegistry(); const log = vi.fn();
  registerTaskCommands(commands, { tasks: new SqliteTaskStore(db, tree), tree });
  registerInboxCommands(commands, { inbox, tree, views, context: new ItemContext(db, tree, { get: () => undefined }) });
  registerAssistantCommands(commands, notBuiltHandlers(ASSISTANT_COMMANDS));
  const clock = new FakeClock(); const world = new FakeCoordWorld(clock); world.add('current'); world.assistants.add('current');
  const target = randomUUID(); world.add(target, { status: 'busy' });
  const delivery = new InMemoryNoticeDelivery(world);
  const messages = new InMemoryMessageService({ clock, facts: world, settings: () => DEFAULT_COORD_SETTINGS, delivery });
  registerCoordCommands(commands, undefined, createMessageHandlers({ messages, settings: () => DEFAULT_COORD_SETTINGS, leafOf: id => world.session(id)?.leafId, access: { openRequestId: () => undefined, request: async () => { throw new Error('unexpected access request'); } } }));
  const wrapper = assistantCalls({ registry, tree, audit, log }); commands.setAssistantCalls(wrapper);
  const caller = { kind: 'mcp', sessionId: 'current', folderId: folder.id, toolSet: 'assistant' } as const;
  return { messages, world, target, delivery, db, tree, folder, other, registry, audit, commands, log, caller, wrapper, close() { messages.dispose(); views.dispose(); inbox.dispose(); db.close(); } };
}
it('audits every changing tool before running and spares reads and tools with their own rows', async () => {
  const r = rig(); try {
    for (const command of r.commands.list().filter(c => c.mcp && inToolSet(c, 'assistant'))) {
      const writes = ![...ASSISTANT_READS, 'assistant_launch', 'assistant_organise'].includes(command.id);
      const before = r.audit.list({ limit: 100 }).length;
      const registry = new CommandRegistry(); registry.setAssistantCalls(r.wrapper);
      registry.register({ ...command, input: z.object({}), run: () => {
        expect(r.audit.list({ limit: 100 }).length, `${command.id} row precedes run`).toBe(before + Number(writes));
        if (writes) expect(r.audit.list({ limit: 1 })[0]?.outcome, `${command.id} pending during run`).toBe('pending'); return 'done';
      } });
      expect(await registry.invoke(command.id, {}, r.caller), `${command.id} result`).toEqual({ ok: true, value: 'done' });
      expect(r.audit.list({ limit: 100 }).length, `${command.id} row count`).toBe(before + Number(writes));
      if (writes) expect(r.audit.list({ limit: 1 })[0]?.outcome, `${command.id} finished`).toBe('ok');
    }
  } finally { r.close(); }
});
it('refuses every own-folder tool before reading or writing from another folder', async () => {
  const r = rig(); try {
    for (const id of OWN_FOLDER_COMMANDS) {
      const run = vi.fn(async () => null);
      await expect(r.wrapper(id, {}, { ...r.caller, folderId: r.other.id }, run), `${id} refuses another folder`).rejects.toMatchObject({ code: 'refused' });
      expect(run, `${id} did not run`).not.toHaveBeenCalled();
    }
    expect(r.audit.list({ limit: 100 }), 'no refusal rows').toEqual([]);
  } finally { r.close(); }
});
it('fails closed on begin, preserves command errors and hides other errors', async () => {
  const r = rig(); const run = vi.fn((): unknown => 'ok');
  r.commands.register({ id: 'future_action', title: 'Future', description: 'Future action', input: z.object({}), ui: {}, mcp: true, toolSets: ['assistant', 'default'], run });
  try {
    const begin = vi.spyOn(r.audit, 'begin').mockImplementationOnce(() => { throw new Error('disk'); });
    expect(await r.commands.invoke('future_action', {}, r.caller), 'begin failure answer').toMatchObject({ error: { code: 'failed', message: ASSISTANT_CALL_FAILED } });
    expect(run, 'begin failure stops operation').not.toHaveBeenCalled(); begin.mockRestore();
    for (const [error, outcome, code] of [[new CommandError('failed', 'fixed'), 'failed', 'failed'], [new CommandError('not_found', 'fixed'), 'refused', 'not_found'], [new Error('private'), 'failed', 'failed']] as const) {
      run.mockImplementationOnce(() => { throw error; });
      expect(await r.commands.invoke('future_action', {}, r.caller), 'error code and safe text').toMatchObject({ error: { code, message: error instanceof CommandError ? 'fixed' : ASSISTANT_CALL_FAILED } });
      expect(r.audit.list({ limit: 1 })[0], 'audit failure outcome').toMatchObject({ outcome, code });
    }
    expect(r.log, 'the begin, the failed command and the unexpected error are logged, the refusal is not').toHaveBeenCalledTimes(3);
    expect(await r.commands.invoke('future_action', {}, { ...r.caller, sessionId: 'former' }), 'former session refused').toMatchObject({ error: { code: 'refused' } });
    const count = r.audit.list({ limit: 100 }).length;
    for (const caller of [{ kind: 'ui' } as const, { ...r.caller, toolSet: 'default' as const }]) expect(await r.commands.invoke('future_action', {}, caller), 'other callers bypass wrapper').toMatchObject({ ok: true });
    expect(r.audit.list({ limit: 100 }), 'other callers leave no rows').toHaveLength(count);
  } finally { r.close(); }
});
it('lists tasks of the user and a former assistant and hides sentence ids in the handover', async () => {
  const r = rig(); try {
    await r.commands.invoke('task_create', { title: 'User task', folderId: r.folder.id }, { kind: 'ui' });
    await r.commands.invoke('task_create', { title: 'Former task' }, r.caller);
    r.registry.begin('next', r.folder.id);
    const result = await r.commands.invoke('task_list', {}, { ...r.caller, sessionId: 'next' });
    expect(JSON.stringify(result), 'user task visible').toContain('User task'); expect(JSON.stringify(result), 'former task visible').toContain('Former task');
    for (const [id, input] of [['task_update', { taskId: 'Sentence chosen by model', state: 'done' }], ['assistant_focus', { nodeId: 'Sentence chosen by model' }]] as const) await r.wrapper(id, input, { ...r.caller, sessionId: 'next' }, async () => null);
    expect(JSON.stringify(r.audit.handoverRows()), 'sentence ids absent').not.toContain('Sentence chosen');
  } finally { r.close(); }
});

it('audits real registered sends and stops delivery when audit begin fails', async () => {
  const r = rig(); const marker = `private-${randomUUID()}`;
  const input = { to: { session: r.target }, subject: marker, body: marker };
  try {
    expect(await r.commands.invoke('message_send', input, r.caller), 'real handler sends').toMatchObject({ ok: true });
    expect(r.audit.list({ limit: 100 }), 'one completed audit row').toHaveLength(1);
    expect(r.audit.list({ limit: 1 })[0], 'successful outcome').toMatchObject({ outcome: 'ok' });
    expect(JSON.stringify(r.audit.list({ limit: 100 })), 'audit omits text').not.toContain(marker);
    expect(JSON.stringify(r.audit.handoverRows()), 'handover omits text').not.toContain(marker);
    expect(JSON.stringify(await r.commands.invoke('message_list', {}, { kind: 'ui' })), 'user sees message text').toContain(marker);
    const count = r.audit.list({ limit: 100 }).length;
    await r.commands.invoke('message_send', { ...input, subject: '' }, r.caller);
    expect(r.audit.list({ limit: 100 }), 'invalid schema adds no audit').toHaveLength(count);
    expect(await r.commands.invoke('message_send', { ...input, to: { session: 'missing' } }, r.caller), 'scope refused').toMatchObject({ error: { code: 'out_of_scope' } });
    expect(r.audit.list({ limit: 1 })[0]?.outcome, 'refusal audit').toBe('refused');
    const rows = r.messages.list({ limit: 100 });
    const enqueue = vi.spyOn(r.delivery, 'enqueue');
    const begin = vi.spyOn(r.audit, 'begin').mockImplementationOnce(() => { throw new Error(marker); });
    expect(await r.commands.invoke('message_send', input, r.caller), 'begin failure sanitized').toMatchObject({ error: { code: 'failed', message: ASSISTANT_CALL_FAILED } });
    expect(r.messages.list({ limit: 100 }), 'begin failure stores nothing').toEqual(rows);
    expect(enqueue, 'begin failure queues no notice').not.toHaveBeenCalled(); begin.mockRestore(); enqueue.mockRestore();
    const send = vi.spyOn(r.messages, 'send').mockImplementationOnce(() => { throw new Error(marker); });
    expect(await r.commands.invoke('message_send', input, r.caller), 'unexpected error sanitized').toMatchObject({ error: { code: 'failed', message: ASSISTANT_CALL_FAILED } });
    expect(r.audit.list({ limit: 1 })[0]?.outcome, 'failed audit').toBe('failed'); send.mockRestore();
    for (let i = 1; i < 30; i++) await r.commands.invoke('message_send', input, r.caller);
    expect(await r.commands.invoke('message_send', input, r.caller), 'rate refusal').toMatchObject({ error: { code: 'limit_reached' } });
    expect(r.audit.list({ limit: 1 })[0]?.outcome, 'rate refusal audited').toBe('refused');
    const before = r.audit.list({ limit: 100 }).length;
    r.world.add('ordinary', { folders: ['team'] }); r.world.add('ordinary-peer', { folders: ['team'] });
    await r.commands.invoke('message_send', { ...input, to: { session: 'ordinary-peer' } }, { kind: 'mcp', sessionId: 'ordinary', folderId: 'team' });
    expect(r.audit.list({ limit: 100 }), 'ordinary sender adds no assistant row').toHaveLength(before);
  } finally { r.close(); }
});

it.each(['note_append', 'note_edit'])('audits %s before the proposal without retaining note payload in handover', async command => {
  const r = rig(); const marker = `private-${randomUUID()}`;
  try {
    const run = vi.fn(async () => ({ access: 'pending' }));
    const input = { noteId: randomUUID(), text: marker, body: marker, changes: [{ oldText: marker, newText: marker }] };
    await r.wrapper(command, input, r.caller, run);
    expect(run, 'audited proposal runs').toHaveBeenCalledOnce();
    expect(r.audit.list({ limit: 1 })[0]?.outcome, 'pending proposal is a successful audited call').toBe('ok');
    expect(JSON.stringify(r.audit.handoverRows()), 'note payload absent from handover').not.toContain(marker);
    vi.spyOn(r.audit, 'begin').mockImplementationOnce(() => { throw new Error('audit unavailable'); });
    await expect(r.wrapper(command, input, r.caller, run), 'audit failure prevents proposal').rejects.toMatchObject({ code: 'failed' });
    expect(run, 'audit failure performs no second proposal').toHaveBeenCalledOnce();
  } finally { r.close(); }
});
