import type { Unsubscribe } from '../events/EventBus';
import { SwarmError, type AgentRunState, type SwarmManager } from '../swarm/index';
import type { WorktreeFact, WorktreeFacts } from './types';

/**
 * `WorktreeFacts` over the swarm manager (0047 section 5.5): the directory and the run state of an agent whose workspace is a
 * worktree. The run state is read at each call, so a write sees the state of its own moment. An agent without a worktree yet,
 * or in another kind of workspace, has no facts. Nothing of the swarm module changes.
 */
export class SwarmWorktreeFacts implements WorktreeFacts {
  constructor(private readonly manager: Pick<SwarmManager, 'status' | 'subscribe'>) {}

  worktree(swarmId: string, agent: string): WorktreeFact | undefined {
    try {
      const found = this.manager.status(swarmId, { kind: 'ui' }).agents.find((candidate) => candidate.name === agent);
      if (found === undefined || found.workspace !== 'worktree' || found.cwd === undefined) return undefined;
      return { path: found.cwd, runState: found.state };
    } catch (error) {
      if (error instanceof SwarmError) return undefined;
      throw error;
    }
  }

  subscribe(listener: (swarmId: string, agent: string, runState: AgentRunState) => void): Unsubscribe {
    return this.manager.subscribe((event) => {
      if (event.type === 'swarm.agent_changed') listener(event.swarmId, event.agent, event.state);
    });
  }
}
