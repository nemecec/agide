import { describe, expect, it } from 'vitest';
import { SwarmError, type SwarmEvent, type SwarmManager, type SwarmStatus } from '../swarm/index';
import { SwarmWorktreeFacts } from './SwarmWorktreeFacts';

type Agent = { name: string; workspace: string; state: string; cwd?: string };

function fake(agents: Agent[]) {
  const listeners = new Set<(event: SwarmEvent) => void>();
  const manager = {
    status: (swarmId: string) => {
      if (swarmId !== 'sw1') throw new SwarmError('not_found', 'no such swarm');
      return { agents } as unknown as SwarmStatus;
    },
    subscribe: (listener: (event: SwarmEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } satisfies Pick<SwarmManager, 'status' | 'subscribe'>;
  return { manager, emit: (event: SwarmEvent) => listeners.forEach((listener) => listener(event)), listeners };
}

describe('SwarmWorktreeFacts', () => {
  it('gives the directory and the current run state of an agent that has a worktree', () => {
    const agents: Agent[] = [{ name: 'worker', workspace: 'worktree', state: 'running', cwd: '/tmp/wt' }];
    const facts = new SwarmWorktreeFacts(fake(agents).manager);
    expect(facts.worktree('sw1', 'worker'), 'a running agent').toEqual({ path: '/tmp/wt', runState: 'running' });
    agents[0]!.state = 'done';
    expect(facts.worktree('sw1', 'worker')?.runState, 'the state is read again at each call').toBe('done');
  });

  it('gives nothing for an unknown swarm or agent, an agent in another kind of workspace, or one that has no directory yet', () => {
    const facts = new SwarmWorktreeFacts(
      fake([
        { name: 'scratch', workspace: 'scratch', state: 'done', cwd: '/tmp/s' },
        { name: 'queued', workspace: 'worktree', state: 'queued' },
      ]).manager,
    );
    expect(facts.worktree('nope', 'worker'), 'unknown swarm').toBeUndefined();
    expect(facts.worktree('sw1', 'ghost'), 'unknown agent').toBeUndefined();
    expect(facts.worktree('sw1', 'scratch'), 'a scratch workspace is no worktree').toBeUndefined();
    expect(facts.worktree('sw1', 'queued'), 'no directory before the first launch').toBeUndefined();
  });

  it('does not hide an error that is not the swarm manager saying it knows nothing', () => {
    const manager = { status: () => { throw new Error('database closed'); }, subscribe: () => () => undefined } as unknown as Pick<SwarmManager, 'status' | 'subscribe'>;
    expect(() => new SwarmWorktreeFacts(manager).worktree('sw1', 'worker'), 'an unexpected failure surfaces').toThrow('database closed');
  });

  it('passes the run state changes of agents on and nothing else, and unsubscribes', () => {
    const { manager, emit, listeners } = fake([]);
    const seen: unknown[] = [];
    const off = new SwarmWorktreeFacts(manager).subscribe((swarmId, agent, state) => seen.push([swarmId, agent, state]));
    emit({ type: 'swarm.agent_changed', swarmId: 'sw1', agent: 'worker', state: 'running' });
    emit({ type: 'swarm.changed', swarmId: 'sw1', state: 'running' } as unknown as SwarmEvent);
    expect(seen, 'only the agent event').toEqual([['sw1', 'worker', 'running']]);
    off();
    expect(listeners.size, 'unsubscribed').toBe(0);
  });
});
