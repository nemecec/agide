import { expect, it } from 'vitest';
import { FakeClock, FakeCoordWorld } from './fakes';
import { messageRelation } from './rules';

/** A swarm whose definition lets its agents message each other gives them their own swarm and no other session of the folder. */
it('keeps an agent of a swarm to its caller and the agents of its own swarm', () => {
  const world = new FakeCoordWorld(new FakeClock());
  world.add('starter', { folders: ['team'] });
  world.add('second-starter', { folders: ['team'] });
  world.add('peer', { folders: ['team'] });
  world.addSwarm('swarm', 'starter', [{ sessionId: 'w1', agent: 'one' }, { sessionId: 'w2', agent: 'two' }], 'swarm', ['team']);
  world.addSwarm('second', 'second-starter', [{ sessionId: 'v1', agent: 'one' }], 'swarm', ['team']);
  const reached = Object.fromEntries(['starter', 'w2', 'v1', 'second-starter', 'peer'].map((recipient) => [recipient, messageRelation(world, 'w1', 'team', recipient, 'ask')]));
  expect(reached, 'the relation of w1 to each session of its folder').toEqual({ starter: 'swarm_caller', w2: 'swarm_sibling', v1: undefined, 'second-starter': undefined, peer: undefined });
});
