import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { CommandSpec } from '../commands/commandTable';
import { CommandError, inToolSet } from '../commands/types';
import { COORD_COMMAND_INPUTS, COORD_COMMANDS, LEASE_COMMANDS, MESSAGE_COMMANDS, registerCoordCommands, toCommandError } from './commands';
import { CoordError, endLines, holdEndLines, MESSAGE_LINES, messageRecordId, offerLines, yieldLines, yieldRecordId } from './types';

const AGENT_TOOLS = ['resource_list', 'resource_acquire', 'resource_lease_status', 'resource_renew', 'resource_release', 'message_peers', 'message_send', 'message_read'];
const USER_ONLY = [
  'resource_lease_revoke',
  'resource_queue_move',
  'resource_set_paused',
  'resource_define',
  'resource_update',
  'resource_delete',
  'resource_reorder',
  'resource_set_builtin',
  'coord_settings',
  'coord_settings_set',
  'coord_lease_log',
  'message_list',
  'message_mute_sender',
];

describe('coordination commands', () => {
  it('make the tools of 0050 section 5.8 for the default and worker sets and none for reviewers', () => {
    const tools = Object.entries(COORD_COMMANDS).filter(([, spec]) => spec.mcp).map(([id]) => id);
    expect(tools.sort(), 'the agent tools').toEqual([...AGENT_TOOLS].sort());
    for (const id of AGENT_TOOLS) {
      const spec: CommandSpec = COORD_COMMANDS[id as keyof typeof COORD_COMMANDS];
      expect(inToolSet(spec, 'default'), `${id} in default`).toBe(true);
      expect(inToolSet(spec, 'worker'), `${id} in worker`).toBe(true);
      expect(inToolSet(spec, 'reviewer'), `${id} not for reviewers`).toBe(false);
    }
  });

  it("keep the user's commands out of the tool list, each with its reason", () => {
    for (const id of USER_ONLY) {
      const spec = COORD_COMMANDS[id as keyof typeof COORD_COMMANDS];
      expect(spec.mcp, `${id} is no tool`).toBe(false);
      expect(spec.ui, `${id} has a UI binding`).not.toBe(false);
      expect('mcpExempt' in spec && spec.mcpExempt.length > 0, `${id} states why`).toBe(true);
    }
    expect(Object.keys(COORD_COMMANDS).sort(), 'every command is listed once').toEqual([...AGENT_TOOLS, ...USER_ONLY].sort());
  });

  it('tell an agent that message_send names access_pending for a denial, an expiry and a refused delivery too, and where to read the state', () => {
    const description = COORD_COMMANDS.message_send.description;
    for (const outcome of ['delivered', 'limit_reached', 'access_pending', 'request_open', 'requestId']) expect(description, `the description names ${outcome}`).toContain(outcome);
    expect(description, 'access_pending also stands for a denial').toContain('denies it');
    expect(description, 'and for an expiry').toContain('expires');
    expect(description, 'and for a refusal at the delivery').toContain('refused at the delivery');
    expect(description, 'where the agent reads the state').toContain('access_request_result');
  });

  it('bind the UI as the record says', () => {
    const bound = Object.entries(COORD_COMMANDS).filter(([, spec]) => spec.ui !== false).map(([id]) => id);
    expect(bound.sort(), 'the bound commands').toEqual(['resource_list', 'resource_acquire', 'resource_lease_status', 'resource_release', ...USER_ONLY].sort());
    expect(Object.keys(COORD_COMMAND_INPUTS).length, 'an input for each').toBe(Object.keys(COORD_COMMANDS).length);
    expect(Object.keys({ ...LEASE_COMMANDS, ...MESSAGE_COMMANDS }), 'the two tables make the whole').toEqual(Object.keys(COORD_COMMANDS));
  });

  it('answer not_built until the builders fill the handlers, and unregister', async () => {
    const registry = new CommandRegistry();
    const off = registerCoordCommands(registry);
    for (const id of Object.keys(COORD_COMMANDS)) {
      const input = id === 'resource_acquire' ? { parts: [{ resourceId: 'disk-home', amount: 1 }], reason: 'x' } : id === 'message_send' ? { to: { session: 's' }, subject: 's', body: '' } : sample(id);
      const result = await registry.invoke(id, input, { kind: 'ui' });
      expect(result, `${id} is not built`).toMatchObject({ ok: false, error: { code: 'not_built' } });
    }
    off();
    expect(registry.list().filter((command) => command.id in COORD_COMMANDS), 'gone').toEqual([]);
  });

  it('leave nothing registered when a message command has its id taken', () => {
    const registry = new CommandRegistry();
    registry.register({ id: 'message_send', title: 'Other', description: 'Another command.', input: MESSAGE_COMMANDS.message_send.input, ui: false, mcp: true, run: () => 'other' });
    expect(() => registerCoordCommands(registry), 'the taken id').toThrow(/already registered/);
    expect(registry.list().map((command) => command.title), 'only the command that had the id').toEqual(['Other']);
  });

  it('map the errors of the services to command errors of the same code', () => {
    const mapped = toCommandError(new CoordError('out_of_scope', 'not yours'));
    expect(mapped, 'a command error').toBeInstanceOf(CommandError);
    expect(mapped, 'the code and message').toMatchObject({ code: 'out_of_scope', message: 'not yours' });
    const other = new Error('x');
    expect(toCommandError(other), 'other errors pass').toBe(other);
  });
});

describe('notice lines', () => {
  it('are made of the app id and fixed words, with record ids that no other user of the planner has', () => {
    const id = 'lease_0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(offerLines(id), 'the offer').toEqual({ noticeLine: `Lease ${id} is ready. Take it with resource_lease_status.`, contextLine: `Your lease ${id} is ready. Take it with resource_lease_status.` });
    expect(endLines(id), 'the end').toEqual({ noticeLine: `Lease ${id} ended. Read why with resource_lease_status.`, contextLine: `Your lease ${id} ended. Read why with resource_lease_status.` });
    expect(yieldLines(id).noticeLine, 'the question names both replies').toMatch(/resource_release.*resource_renew/);
    expect(yieldLines(id).contextLine, 'and its context line').toContain(id);
    for (const line of Object.values(yieldLines(id))) expect(line, 'the waiter question says that another session waits').toMatch(/waits/i);
    for (const line of Object.values(holdEndLines(id))) {
      expect(line, 'the hold-end question claims no waiter').not.toMatch(/waits/i);
      expect(line, 'and names the lease').toContain(id);
    }
    expect(yieldRecordId(id), 'the question record').toBe(`yield:${id}`);
    expect(messageRecordId('s1'), 'the message record').toBe('msgs:s1');
    expect(MESSAGE_LINES, 'the message lines').toEqual({ noticeLine: 'Messages from other agent sessions wait. Read them with message_read.', contextLine: 'Messages from other agent sessions wait for you. Read them with message_read.' });
  });
});

/** The smallest valid input of a command. */
function sample(id: string): Record<string, unknown> {
  switch (id) {
    case 'resource_lease_status':
    case 'resource_release':
    case 'resource_lease_revoke':
    case 'resource_queue_move':
      return { leaseId: 'lease_x' };
    case 'resource_renew':
      return { leaseId: 'lease_x', minutes: 10 };
    case 'resource_set_paused':
      return { resourceId: 'disk-home', paused: true };
    case 'resource_define':
      return { definition: { id: 'desk', title: 'Desk', kind: 'exclusive' } };
    case 'resource_update':
      return { resourceId: 'desk', changes: { title: 'Desk 2' } };
    case 'resource_delete':
      return { resourceId: 'desk' };
    case 'resource_reorder':
      return { resourceIds: ['desk'] };
    case 'resource_set_builtin':
      return { resourceId: 'docker-disk', on: true };
    case 'message_mute_sender':
      return { sessionId: 's', muted: true };
    default:
      return {};
  }
}

it('offers send to ordinary and assistant tools but never reviewers', () => {
  for (const set of ['default', 'worker', 'assistant'] as const) expect(inToolSet(COORD_COMMANDS.message_send, set), `${set} send tool`).toBe(true);
  expect(inToolSet(COORD_COMMANDS.message_send, 'reviewer'), 'reviewer has no send tool').toBe(false);
});
