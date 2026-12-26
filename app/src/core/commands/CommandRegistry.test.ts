import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from './CommandRegistry';
import { CommandError, type Caller } from './types';

const ui: Caller = { kind: 'ui' };
const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };

function registryWithEcho(mcp: boolean): CommandRegistry {
  const registry = new CommandRegistry();
  registry.register({
    id: 'test_echo',
    title: 'Echo',
    description: 'Returns the text and the caller kind.',
    input: z.object({ text: z.string().min(1) }),
    ui: false,
    mcp,
    run: ({ text }, { caller }) => ({ text, caller: caller.kind }),
  });
  return registry;
}

describe('CommandRegistry', () => {
  it('runs a command with parsed input and the caller', async () => {
    const result = await registryWithEcho(true).invoke('test_echo', { text: 'hi' }, agent);
    expect(result, 'value carries input and caller kind').toEqual({ ok: true, value: { text: 'hi', caller: 'mcp' } });
  });

  it('returns invalid_input without running the command when the schema rejects the input', async () => {
    const result = await registryWithEcho(true).invoke('test_echo', { text: '' }, ui);
    expect(result, 'empty text fails validation').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('hides commands without mcp exposure from MCP callers only', async () => {
    const registry = registryWithEcho(false);
    expect(await registry.invoke('test_echo', { text: 'x' }, agent), 'MCP caller sees not_found').toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await registry.invoke('test_echo', { text: 'x' }, ui), 'UI caller can run it').toMatchObject({ ok: true });
  });

  it('passes a CommandError code through and wraps other errors as failed', async () => {
    const registry = new CommandRegistry();
    const base = { title: 't', description: 'd', input: z.object({}), ui: false as const, mcp: true };
    registry.register({ ...base, id: 'test_scope', run: () => { throw new CommandError('out_of_scope', 'no'); } });
    registry.register({ ...base, id: 'test_crash', run: () => { throw new Error('boom'); } });
    expect(await registry.invoke('test_scope', {}, agent), 'own code kept').toMatchObject({ error: { code: 'out_of_scope' } });
    expect(await registry.invoke('test_crash', {}, agent), 'plain error becomes failed').toMatchObject({
      error: { code: 'failed', message: 'boom' },
    });
  });

  it('rejects ids that do not follow <area>_<verb> and duplicate ids', () => {
    const registry = registryWithEcho(true);
    const command = { title: 't', description: 'd', input: z.object({}), ui: false as const, mcp: false, run: () => null };
    expect(() => registry.register({ ...command, id: 'CreateFolder' }), 'camel case id is rejected').toThrow();
    expect(() => registry.register({ ...command, id: 'test_echo' }), 'duplicate id is rejected').toThrow();
  });
});

describe('the wrapper of the assistant\'s calls', () => {
  const assistant: Caller = { ...agent, toolSet: 'assistant' };
  const base = { title: 't', description: 'd', input: z.strictObject({ limit: z.number().default(5) }), ui: false as const, mcp: true };

  function setup() {
    const registry = new CommandRegistry();
    const ran: unknown[] = [];
    const run = (input: { limit: number }, { caller }: { caller: Caller }) => {
      ran.push([input, caller]);
      return `read ${input.limit}`;
    };
    registry.register({ ...base, id: 'test_read', toolSets: ['assistant'], run });
    registry.register({ ...base, id: 'test_shared', toolSets: ['default', 'worker', 'reviewer', 'assistant'], run });
    registry.register({ ...base, id: 'test_plain', run });
    return { registry, ran };
  }

  it('runs a command of the tool set through the wrapper and answers what the wrapper returns', async () => {
    const { registry, ran } = setup();
    const calls: unknown[] = [];
    registry.setAssistantCalls(async (commandId, input, caller, run) => {
      calls.push([commandId, input, caller, ran.length]);
      return { wrapped: await run() };
    });
    expect(await registry.invoke('test_read', {}, assistant), 'the answer of the wrapper').toEqual({ ok: true, value: { wrapped: 'read 5' } });
    expect(calls, 'the wrapper got the id, the input after the schema and the caller, before the command ran').toEqual([['test_read', { limit: 5 }, assistant, 0]]);
    expect(ran, 'the command ran once').toEqual([[{ limit: 5 }, assistant]]);
  });

  it('hands the wrapper a run that nothing starts but the wrapper', async () => {
    const { registry, ran } = setup();
    registry.setAssistantCalls(() => Promise.resolve('held back'));
    expect(await registry.invoke('test_read', {}, assistant), 'the answer without a run').toEqual({ ok: true, value: 'held back' });
    expect(ran, 'the command did not run').toEqual([]);
  });

  it('leaves every other call alone', async () => {
    const { registry, ran } = setup();
    let wrapped = 0;
    registry.setAssistantCalls((_id, _input, _caller, run) => {
      wrapped += 1;
      return run();
    });
    const callers: readonly (readonly [string, Caller])[] = [
      ['the user', ui],
      ['a caller without a tool set', agent],
      ['a caller with the default set', { ...agent, toolSet: 'default' }],
      ['a worker', { ...agent, toolSet: 'worker' }],
      ['a reviewer', { ...agent, toolSet: 'reviewer' }],
    ];
    for (const [who, caller] of callers) expect(await registry.invoke('test_shared', {}, caller), who).toEqual({ ok: true, value: 'read 5' });
    expect(await registry.invoke('test_plain', {}, assistant), 'a command that does not name the set').toEqual({ ok: true, value: 'read 5' });
    expect(ran.length, 'each command ran').toBe(callers.length + 1);
    expect(await registry.invoke('test_read', { limit: 'many' }, assistant), 'an input that fails its schema').toMatchObject({ error: { code: 'invalid_input' } });
    expect(wrapped, 'the calls that reached the wrapper').toBe(0);
  });

  it('keeps the code of a CommandError and turns another error into failed', async () => {
    const { registry } = setup();
    registry.setAssistantCalls(() => Promise.reject(new CommandError('refused', 'not here')));
    expect(await registry.invoke('test_read', {}, assistant), 'a CommandError of the wrapper').toEqual({ ok: false, error: { code: 'refused', message: 'not here' } });
    registry.setAssistantCalls(() => Promise.reject(new Error('boom')));
    expect(await registry.invoke('test_read', {}, assistant), 'another error, from the wrapper set last').toEqual({ ok: false, error: { code: 'failed', message: 'boom' } });
  });

  it('gives the wrapper the error of the command to answer', async () => {
    const { registry } = setup();
    registry.register({ ...base, id: 'test_crash', toolSets: ['assistant'], run: () => { throw new Error('a path of the user'); } });
    registry.setAssistantCalls(async (_id, _input, _caller, run) => {
      try {
        return await run();
      } catch {
        throw new CommandError('failed', 'the app could not do this');
      }
    });
    expect(await registry.invoke('test_crash', {}, assistant), 'the text of the wrapper').toEqual({ ok: false, error: { code: 'failed', message: 'the app could not do this' } });
  });

  it('runs the command for the assistant as for the others while no wrapper is set', async () => {
    const { registry } = setup();
    expect(await registry.invoke('test_read', { limit: 2 }, assistant), 'the command itself').toEqual({ ok: true, value: 'read 2' });
  });
});

it('preserves the caller input before trimming and defaults for every caller', async () => {
  const registry = new CommandRegistry();
  registry.setAssistantCalls(async (_id, _input, _caller, run) => run());
  const raw = { text: ' hello ' };
  registry.register({ id: 'raw_test', title: 'Raw', description: 'Raw input', input: z.object({ text: z.string().trim(), count: z.number().default(2) }), ui: {}, mcp: true, toolSets: ['default', 'assistant'], run: (input, ctx) => {
    expect(input, 'parsed text and default').toEqual({ text: 'hello', count: 2 });
    expect(ctx.rawInput, 'original object identity').toBe(raw);
  } });
  for (const caller of [{ kind: 'ui' } as const, { kind: 'mcp', sessionId: 's', folderId: 'f' } as const, { kind: 'mcp', sessionId: 's', folderId: 'f', toolSet: 'assistant' } as const]) {
    expect(await registry.invoke('raw_test', raw, caller), 'caller reaches handler').toMatchObject({ ok: true });
  }
  registry.register({ id: 'no_input', title: 'Empty', description: 'Empty input', input: z.unknown(), ui: {}, mcp: false, run: (_input, ctx) => {
    expect(ctx.rawInput, 'undefined input stays undefined').toBeUndefined();
  } });
  expect(await registry.invoke('no_input', undefined, { kind: 'ui' }), 'empty input reaches handler').toMatchObject({ ok: true });
});

describe('the removal of a command', () => {
  const answering = (run: () => unknown) => ({ id: 'test_value', title: 'Value', description: 'Returns a value.', input: z.object({}), ui: false as const, mcp: true, run });

  it('leaves a later command of the same id when it is called again', async () => {
    const registry = new CommandRegistry();
    const removeFirst = registry.register(answering(() => 'first'));
    removeFirst();
    const removeSecond = registry.register(answering(() => 'second'));
    removeFirst();
    expect(await registry.invoke('test_value', {}, ui), 'the later command').toEqual({ ok: true, value: 'second' });
    removeSecond();
    expect(await registry.invoke('test_value', {}, ui), 'its own removal takes it away').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('leaves a call that runs with the command that it started on', async () => {
    const registry = new CommandRegistry();
    const gate = Promise.withResolvers<string>();
    const removeFirst = registry.register(answering(() => gate.promise));
    const call = registry.invoke('test_value', {}, ui);
    removeFirst();
    registry.register(answering(() => 'second'));
    gate.resolve('first');
    expect(await call, 'the answer of the command that was removed').toEqual({ ok: true, value: 'first' });
  });
});
