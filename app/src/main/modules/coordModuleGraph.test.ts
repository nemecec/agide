import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COORD_COMMANDS, LEASE_COMMANDS } from '../../core/coord/index';
import { toolsFrom } from '../../core/mcp/tools';
import { startAppModules, type AppModules } from '../appForTests';

/**
 * The coordination module as the contracts step leaves it: its place in the module order, the in-memory services over the
 * built-in definitions, and the commands that answer `not_built`. The builders of the leases and the messages replace the
 * services and the answers, and the cases about the `not_built` answers change with them; the place in the order, the tool
 * lists and the parity of the commands stay.
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coord-graph-'));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const ui = { kind: 'ui' } as const;

describe('the coordination module in the real module graph', () => {
  it('provides its service after swarm and right before review', async () => {
    app = await startAppModules({ dataDir: dir });
    const keys = Object.keys(app.services);
    expect(keys.slice(keys.indexOf('swarm'), keys.indexOf('swarm') + 3), 'swarm, coord, review').toEqual(['swarm', 'coord', 'review']);
  });

  it('lists the built-in resources that are on by default for the user', async () => {
    app = await startAppModules({ dataDir: dir });
    expect(app.services.coord.leases.resources(ui).map((view) => view.definition.id), 'free disk and the app-started count').toEqual(['disk-home', 'app-agents']);
  });

  it('registers every command, answering not_built', async () => {
    app = await startAppModules({ dataDir: dir });
    for (const id of Object.keys(COORD_COMMANDS)) expect(app.commands.get(id), `${id} is registered`).toBeDefined();
    expect(await app.commands.invoke('resource_list', {}, ui), 'the lease commands').toMatchObject({ ok: false, error: { code: 'not_built' } });
    expect(await app.commands.invoke('message_list', {}, ui), 'the message commands').toMatchObject({ ok: false, error: { code: 'not_built' } });
  });

  it('offers the agent tools to default and worker sessions and none to reviewers, and never the commands of the user', async () => {
    app = await startAppModules({ dataDir: dir });
    const coordTools = (set: 'default' | 'worker' | 'reviewer') =>
      toolsFrom(app!.commands, 'app', set)
        .map((tool) => tool.name)
        .filter((name) => name in COORD_COMMANDS)
        .sort();
    const agentTools = Object.entries(COORD_COMMANDS)
      .filter(([, spec]) => spec.mcp)
      .map(([id]) => id)
      .sort();
    expect(coordTools('default'), 'default sessions').toEqual(agentTools);
    expect(coordTools('worker'), 'swarm workers').toEqual(agentTools);
    expect(coordTools('reviewer'), 'reviewers').toEqual([]);
    expect(coordTools('default'), 'no exempt command').not.toContain('resource_lease_revoke');
    expect(Object.keys(LEASE_COMMANDS), 'the lease table').toContain('resource_define');
  });

  it('forwards the events of the services to the app bus', async () => {
    app = await startAppModules({ dataDir: dir });
    const events: string[] = [];
    app.events.onAny((event) => {
      if (event.type.startsWith('coord.')) events.push(event.type);
    });
    const controller = new AbortController();
    const request = app.services.coord.appLeases.acquire('review-check', 'run-1', [{ resourceId: 'disk-home', amount: 1 }], controller.signal);
    controller.abort();
    await expect(request, 'no figure is measured, so the app request waits until the abort').rejects.toBeDefined();
    expect(events, 'lease events reached the bus').toContain('coord.lease_changed');
  });
});
