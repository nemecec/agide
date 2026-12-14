import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SWARM_SETTINGS } from '../settings';
import type { SwarmCaller, SwarmStatus } from '../types';
import { scratchSwarm } from './swarmManagerContract';
import { createRig, type ManagerRig } from './testRig';

const UI: SwarmCaller = { kind: 'ui' };
const TOOL = '/tool Bash {"command":"true"}';

let rig: ManagerRig;
afterEach(async () => {
  if (rig === undefined) return;
  rig.runtime.holdExits = false;
  for (const id of rig.runtime.heldExits()) rig.runtime.finishExit(id);
  await rig.close();
});

const until = async (check: () => boolean, what: string | (() => string)): Promise<void> => {
  const deadline = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${typeof what === 'string' ? what : what()}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};
const agentOf = (status: SwarmStatus, name: string) => status.agents.find((agent) => agent.name === name)!;

/** Ends every process that waits for its exit until the swarm is done. */
async function finishAll(swarmId: string): Promise<SwarmStatus> {
  let status = rig.manager.status(swarmId, UI);
  await until(() => {
    for (const id of rig.runtime.heldExits()) rig.runtime.finishExit(id);
    status = rig.manager.status(swarmId, UI);
    return status.state === 'done';
  }, () => `the swarm to finish; agents ${JSON.stringify(status.agents.map((agent) => [agent.name, agent.state]))}`);
  return status;
}

describe('a message to an agent whose process closed its input and has not exited', () => {
  it('queues an interrupted agent whose keep time ran out and resumes it with the message after the exit', async () => {
    rig = createRig({ timers: 'manual' });
    rig.runtime.holdExits = true;
    const swarm = await rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: TOOL }]) }, UI);
    await rig.manager.interrupt(swarm.swarmId, { agent: 'a' }, UI);
    const sessionId = agentOf(rig.manager.status(swarm.swarmId, UI), 'a').sessionId!;
    expect(agentOf(rig.manager.status(swarm.swarmId, UI), 'a').state, 'interrupted by the user').toBe('interrupted');
    rig.clock.advance(DEFAULT_SWARM_SETTINGS.interruptedKeepSeconds * 1_000);
    expect(rig.runtime.heldExits(), 'the keep time ended the process: its input is closed and its exit is pending').toEqual([sessionId]);

    await rig.manager.send(swarm.swarmId, { agent: 'a', message: '/text go on' }, UI);
    expect(agentOf(rig.manager.status(swarm.swarmId, UI), 'a').state, 'the agent waits for the exit').toBe('queued');
    expect(rig.runtime.launches.length, 'no second process starts while the first lives').toBe(1);

    rig.runtime.finishExit(sessionId);
    await until(() => rig.runtime.launches.length === 2, 'the resume');
    expect(rig.runtime.launches[1], 'the resume of the same session starts with the message').toMatchObject({ sessionId, firstMessage: '/text go on' });
    expect(agentOf(await finishAll(swarm.swarmId), 'a'), 'the resumed run ended the agent').toMatchObject({ state: 'done' });
  });

  it('keeps the agent from counting as done, so a later stage waits for its resumed run', async () => {
    rig = createRig();
    rig.runtime.holdExits = true;
    const swarm = await rig.manager.start(
      {
        definition: scratchSwarm([
          { name: 'a', prompt: `${TOOL}\n/text first` },
          { name: 'b', stage: 1, prompt: '/text b' },
        ]),
      },
      UI,
    );
    const first = agentOf(rig.manager.status(swarm.swarmId, UI), 'a');
    rig.manager.answerApproval(swarm.swarmId, 'a', first.openApprovals[0]!.requestId, 'allow');
    await until(() => rig.runtime.heldExits().length === 1, 'the process to close its input');

    await rig.manager.send(swarm.swarmId, { agent: 'a', message: '/text second' }, UI);
    rig.runtime.finishExit(first.sessionId!);
    const status = await finishAll(swarm.swarmId);
    expect(
      rig.runtime.launches.map((launch) => launch.title),
      'a ran twice before b started',
    ).toEqual(['a', 'a', 'b']);
    expect(status.agents.map((agent) => agent.state), 'both agents are done').toEqual(['done', 'done']);
  });

  it('does not remove a stopped swarm while the process of an agent with a message has not exited', async () => {
    rig = createRig();
    rig.runtime.holdExits = true;
    const swarm = await rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: `${TOOL}\n/text first` }]) }, UI);
    const first = agentOf(rig.manager.status(swarm.swarmId, UI), 'a');
    rig.manager.answerApproval(swarm.swarmId, 'a', first.openApprovals[0]!.requestId, 'allow');
    await until(() => rig.runtime.heldExits().length === 1, 'the process to close its input');
    await rig.manager.send(swarm.swarmId, { agent: 'a', message: '/text second' }, UI);

    const stopping = rig.manager.stop(swarm.swarmId, {}, UI);
    await until(() => rig.runtime.stops.length > 0, 'the runtime to be told to stop the process');
    await expect(rig.manager.remove(swarm.swarmId, {}, UI), 'the process runs in the workspace of the swarm').rejects.toMatchObject({ code: 'refused' });

    rig.runtime.finishExit(first.sessionId!);
    await stopping;
    expect(agentOf(rig.manager.status(swarm.swarmId, UI), 'a'), 'the agent ended stopped').toMatchObject({ state: 'stopped' });
    expect(await rig.manager.remove(swarm.swarmId, {}, UI), 'the swarm goes after the exit').toMatchObject({ removed: true });
  });
});
