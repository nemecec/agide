import { isAbsolute } from 'node:path';
import { cutAtCharacter } from '../../inbox/text';
import type { Caller } from '../../commands/index';
import type { DefaultPermissionMode } from '../../permissions/types';
import type { SwarmId } from '../../swarm/types';
import type { ReviewCommandInput } from '../commands';
import { UNDECIDED_STATES } from '../manager/ReviewInbox';
import { ReviewError, type ChangesetStore, type ReviewCaller, type ReviewSwarmFacts, type TestRunStore } from '../types';
import { baseFixDraft } from './baseDraft';
import type { CommitResolver } from './commitResolver';
import type { BaseChecks, BaseFixDraft, BaseJobRecord, BaseStatusEntry, BaseStatusResult, BaseVerdictResult } from './types';

export interface BaseCommandDeps {
  /** The base checks once the pipeline is connected. */
  readonly bases: () => BaseChecks | undefined;
  readonly facts: Pick<ReviewSwarmFacts, 'swarm' | 'agentOf' | 'callerSessionOf' | 'folderOf' | 'inScope'>;
  readonly store: Pick<ChangesetStore, 'list' | 'policy'> & Pick<TestRunStore, 'testFailures'>;
  /** The base commit of the swarm and the hash of the policy it started with; undefined for a swarm without a review setup. */
  readonly swarmPair: (swarmId: SwarmId) => { readonly commitId: string; readonly policyHash: string } | undefined;
  readonly resolver: CommitResolver;
  /** Reads a command caller as a review caller. */
  readonly callerOf: (caller: Caller) => ReviewCaller;
  /** The mode that new sessions of the profile start in: the draft of a fix swarm starts in it. */
  readonly defaultPermissionMode: () => DefaultPermissionMode;
}

export interface BaseCommandHandlers {
  review_base_status(input: ReviewCommandInput<'review_base_status'>, caller: Caller): BaseStatusResult;
  review_base_verdict(input: ReviewCommandInput<'review_base_verdict'>, caller: Caller): Promise<BaseVerdictResult>;
  review_base_rerun(input: ReviewCommandInput<'review_base_rerun'>, caller: Caller): BaseJobRecord;
  review_base_fix_draft(input: ReviewCommandInput<'review_base_fix_draft'>, caller: Caller): BaseFixDraft;
}

const GONE = 'the swarm does not exist';
const BASE_TEXT_MAX = 200;

/** The handlers of the base commands (0045 section 4.7). */
export function baseCommandHandlers(deps: BaseCommandDeps): BaseCommandHandlers {
  const { facts, store } = deps;
  const bases = (): BaseChecks => {
    const connected = deps.bases();
    if (connected === undefined) throw new ReviewError('failed', 'the base checks are not connected');
    return connected;
  };
  const existing = (swarmId: SwarmId): void => {
    if (facts.swarm(swarmId) === undefined) throw new ReviewError('not_found', GONE);
  };
  /** The swarm's scope (0041): its agents, the session that started it, and the sessions whose folder holds it. Reviewers see no swarm. */
  const inScope = (swarmId: SwarmId, caller: ReviewCaller): boolean => {
    if (caller.kind === 'ui') return true;
    if (caller.kind === 'reviewer') return false;
    const agent = facts.agentOf(caller.sessionId);
    if (agent !== undefined) return agent.swarmId === swarmId;
    if (facts.callerSessionOf(swarmId) === caller.sessionId) return true;
    const folder = facts.folderOf(swarmId);
    return folder !== undefined && facts.inScope(folder, caller.folderId);
  };

  return {
    review_base_status: (input, caller) => {
      existing(input.swarmId);
      if (!inScope(input.swarmId, deps.callerOf(caller))) throw new ReviewError('out_of_scope', 'the swarm is outside your scope');
      const checks = bases();
      const pairs = new Map<string, { commitId: string; policyHash: string; use: BaseStatusEntry['use'] }>();
      const add = (commitId: string, policyHash: string, use: BaseStatusEntry['use']): void => void (pairs.has(`${commitId}\0${policyHash}`) || pairs.set(`${commitId}\0${policyHash}`, { commitId, policyHash, use }));
      const own = deps.swarmPair(input.swarmId);
      if (own !== undefined) add(own.commitId, own.policyHash, 'swarm');
      for (const changeset of store.list({ swarmId: input.swarmId, states: UNDECIDED_STATES })) add(changeset.baseCommit, changeset.policyHash, 'changeset');
      return {
        swarmId: input.swarmId,
        pairs: [...pairs.values()].map((pair): BaseStatusEntry => {
          const verdict = checks.verdict(pair.commitId, pair.policyHash);
          const { job } = verdict;
          return {
            ...pair,
            state: verdict.state,
            job: job === undefined ? null : { id: job.id, state: job.state, trigger: job.trigger, requestedAt: job.requestedAt, endedAt: job.endedAt },
            tests: verdict.check?.tests ?? null,
            baseline: verdict.baseline?.state ?? 'none',
          };
        }),
      };
    },

    review_base_verdict: async (input) => {
      if (!isAbsolute(input.repository)) throw new ReviewError('refused', 'the repository must be an absolute path');
      const text = (input.base ?? '').trim();
      if (text.startsWith('-')) throw new ReviewError('refused', 'a base does not start with a dash');
      if (text.length > BASE_TEXT_MAX) throw new ReviewError('refused', `a base is at most ${BASE_TEXT_MAX} characters`);
      const checks = bases();
      const resolved = await deps.resolver.resolve(input.repository, text === '' ? 'HEAD' : text);
      if (resolved.kind === 'no_repository') return [];
      if (resolved.kind === 'no_commit') throw new ReviewError('not_found', `no commit is named ${JSON.stringify(text === '' ? 'HEAD' : cutAtCharacter(text, 80))} in this repository`);
      return checks.verdictsOfCommit(resolved.commitId);
    },

    review_base_rerun: (input) => {
      existing(input.swarmId);
      return bases().rerun(input.swarmId, input.commitId, input.policyHash);
    },

    review_base_fix_draft: (input) => {
      const swarm = facts.swarm(input.swarmId);
      if (swarm === undefined) throw new ReviewError('not_found', GONE);
      if (swarm.repository === undefined) throw new ReviewError('refused', 'the swarm has no repository');
      const verdict = bases().verdict(input.commitId, input.policyHash);
      if (verdict.state !== 'red') throw new ReviewError('refused', 'the base check of this commit is not red');
      const command = (verdict.check?.command ?? store.policy(input.policyHash)?.effective.check?.command ?? []).join(' ');
      return baseFixDraft({
        repositoryPath: swarm.repository.path,
        commitId: input.commitId,
        policyHash: input.policyHash,
        command,
        permissionMode: deps.defaultPermissionMode(),
        failures: verdict.check === undefined ? [] : store.testFailures(verdict.check.id),
        outputTail: verdict.check?.outputTail ?? '',
      });
    },
  };
}
