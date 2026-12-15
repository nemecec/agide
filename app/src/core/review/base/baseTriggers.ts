import { ENDED_RUN_STATES, type AgentRunState, type SwarmEvent, type SwarmId, type SwarmState } from '../../swarm/types';
import type { PolicySnapshot } from '../schemas';
import type { ChangesetStore, ReviewSwarmFacts, ReviewSwarmView, SwarmMergeResult } from '../types';
import type { BaseRequest, BaseVerdict } from './types';

/**
 * The job that the start of a swarm queues for its base: the base commit and the policy of the swarm. A swarm without a
 * worktree agent, without a repository snapshot or with a policy that has no check command queues none.
 */
export function swarmStartRequest(input: { readonly swarmId: SwarmId; readonly view: ReturnType<ReviewSwarmFacts['swarm']>; readonly commonDir: string | undefined; readonly policy: PolicySnapshot }): BaseRequest | undefined {
  const { swarmId, view, commonDir, policy } = input;
  if (view?.repository === undefined || commonDir === undefined || policy.effective.check === undefined) return undefined;
  if (!view.agents.some((agent) => agent.workspace === 'worktree')) return undefined;
  return { swarmId, commonDir, commitId: view.repository.baseCommit, policyHash: policy.hash, policy: policy.effective, trigger: 'swarm_start' };
}

/**
 * The jobs that a merge queues: the next base of each merged agent is its merged checkpoint. An agent that has ended
 * needs no job until a capture asks for one, so only an agent that is running or waiting gets one. The merge gate
 * requires every worktree agent to have ended, so through the merge of the module this function returns none.
 */
export function mergeRequests(input: { readonly merged: SwarmMergeResult['merged']; readonly store: Pick<ChangesetStore, 'get' | 'policy'>; readonly facts: Pick<ReviewSwarmFacts, 'swarm'> }): BaseRequest[] {
  const requests: BaseRequest[] = [];
  for (const entry of input.merged) {
    const changeset = input.store.get(entry.changesetId);
    if (changeset === undefined) continue;
    const agent = input.facts.swarm(changeset.swarmId)?.agents.find((candidate) => candidate.name === changeset.agent);
    const policy = input.store.policy(changeset.policyHash)?.effective;
    if ((agent?.state !== 'running' && agent?.state !== 'waiting') || policy?.check === undefined) continue;
    requests.push({ swarmId: changeset.swarmId, commonDir: changeset.commonDir, commitId: changeset.checkpointCommit, policyHash: changeset.policyHash, policy, trigger: 'merge' });
  }
  return requests;
}

export const ENDED_SWARM_STATES: readonly SwarmState[] = ['done', 'failed', 'stopped'];

/**
 * True while a job that the swarm asked for with "Run base again" is open, in the base of the swarm or in the base of one of
 * its changesets. A job that another swarm asked for does not count: that swarm decides about it.
 */
export function userJobOpen(
  swarmId: SwarmId,
  own: { readonly commitId: string; readonly policyHash: string } | undefined,
  changesets: readonly { readonly baseCommit: string; readonly policyHash: string }[],
  verdict: (commitId: string, policyHash: string) => BaseVerdict,
): boolean {
  const pairs = [...(own === undefined ? [] : [own]), ...changesets.map((changeset) => ({ commitId: changeset.baseCommit, policyHash: changeset.policyHash }))];
  return pairs.some((pair) => {
    const { state, job } = verdict(pair.commitId, pair.policyHash);
    return state === 'pending' && job?.trigger === 'user' && job.swarmId === swarmId;
  });
}

/** The states of a worktree agent whose end brings a capture: an interrupted agent that the stop of the swarm reaches ends later. */
const WORKING_STATES: readonly AgentRunState[] = ['queued', 'running', 'waiting', 'interrupted'];

/** True while a worktree agent of the swarm is in a state that ends in a capture. */
export function hasWorkingAgent(agents: ReviewSwarmView['agents'] | readonly { readonly workspace: string; readonly state: AgentRunState }[] | undefined): boolean {
  return agents?.some((agent) => agent.workspace === 'worktree' && WORKING_STATES.includes(agent.state)) ?? false;
}

/**
 * Releases the base jobs of a swarm that ended. A removed swarm lets go at once. A swarm that ended lets go once every
 * worktree agent has stopped running, no capture is in flight, the captures have run and none of its changesets waits
 * for its check: a check waits for the job of its pair, so a job that is released earlier makes the check ask for a new
 * one. A stop ends the swarm before the agents it stops, and an agent that the stop ends at once brings its capture
 * after the end of the swarm, so the end of each agent is looked at again after its capture. A job that the user asked
 * for with "Run base again" is not released with the end of the swarm, also not after a restart.
 */
export class BaseReleases {
  private readonly ended = new Set<SwarmId>();

  constructor(
    private readonly deps: {
      /** Settles when the captures that are running for the swarm have ended. */
      readonly captures: (swarmId: SwarmId) => Promise<unknown>;
      /** True while a worktree agent of the swarm can end: its end brings a capture, and the capture a check (`hasWorkingAgent`). */
      readonly working: (swarmId: SwarmId) => boolean;
      /** True from the end of a worktree agent of the swarm until its capture has stored its changeset or failed. */
      readonly capturing: (swarmId: SwarmId) => boolean;
      /** True while a job that the swarm asked for as a user's "Run base again" is open. */
      readonly held: (swarmId: SwarmId) => boolean;
      /** True while a changeset of the swarm is captured or being checked. */
      readonly checking: (swarmId: SwarmId) => boolean;
      readonly release: (swarmId: SwarmId) => void;
    },
  ) {}

  /** The swarm events, after the capture that an agent's end starts has been registered. */
  onSwarm(event: SwarmEvent): void {
    if (event.type === 'swarm.removed') {
      this.ended.delete(event.swarmId);
      this.deps.release(event.swarmId);
    } else if (event.type === 'swarm.changed' && ENDED_SWARM_STATES.includes(event.state)) {
      this.ended.add(event.swarmId);
      this.afterCaptures(event.swarmId);
    } else if (event.type === 'swarm.agent_changed' && ENDED_RUN_STATES.includes(event.state) && this.ended.has(event.swarmId)) {
      this.afterCaptures(event.swarmId);
    }
  }

  /** The swarms that had ended before this instance started: the same rule applies to them. */
  sweep(swarmIds: readonly SwarmId[]): void {
    for (const swarmId of swarmIds) {
      this.ended.add(swarmId);
      this.settle(swarmId);
    }
  }

  /** A changeset of the swarm moved on: when none is left that waits for its check, the jobs go. */
  onChangeset(swarmId: SwarmId): void {
    this.settle(swarmId);
  }

  private afterCaptures(swarmId: SwarmId): void {
    void this.deps.captures(swarmId).then(() => this.settle(swarmId));
  }

  private settle(swarmId: SwarmId): void {
    if (!this.ended.has(swarmId) || this.deps.working(swarmId) || this.deps.capturing(swarmId) || this.deps.checking(swarmId) || this.deps.held(swarmId)) return;
    this.ended.delete(swarmId);
    this.deps.release(swarmId);
  }
}
