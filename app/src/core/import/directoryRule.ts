import type { ClaudeFs } from '../claudefs/types';
import { refusedSessionDirectory } from '../isolation/appState';
import type { DirectoryRefusal, ImportCandidate } from './types';

/** Whether a session may run in a directory under one target: see `refusedSessionDirectory`. */
export type DirectoryRule = (cwd: string) => ReturnType<typeof refusedSessionDirectory>;

/** The rule for a target whose agents a sandbox confines, or does not. It keeps its answer per directory, so it serves one command or one job. */
export function directoryRule(appRoot: string, confined: boolean): DirectoryRule {
  const answers = new Map<string, ReturnType<DirectoryRule>>();
  return cwd => {
    if (!answers.has(cwd)) answers.set(cwd, refusedSessionDirectory(cwd, appRoot, () => confined));
    return answers.get(cwd);
  };
}

/** A target profile from one read of its settings, so that a command or a job judges every session by the same provider. */
export interface ImportTarget {
  readonly folder?: string;
  readonly unavailable?: string;
  readonly refusesDirectory: DirectoryRule;
}

/** The code of a session that the rule keeps out, by its answer. */
export const REFUSAL_CODES = { inside: 'folder_in_app_data', holds: 'folder_refused' } as const satisfies Record<NonNullable<ReturnType<DirectoryRule>>, DirectoryRefusal>;

/** What keeps a session out of the target: the directory that its transcript records, or `real`, where that directory lies. */
export function directoryRefusal(rule: DirectoryRule, recorded: string, real: string): DirectoryRefusal | undefined {
  const answers = [rule(recorded), rule(real)];
  if (answers.includes('inside')) return REFUSAL_CODES.inside;
  return answers.includes('holds') ? REFUSAL_CODES.holds : undefined;
}

/** The same for a scanned session. A transcript without a directory, or with one that does not exist, is not a question for the rule. */
export function candidateRefusal(fs: Pick<ClaudeFs, 'realpath'>, candidate: ImportCandidate, rule: DirectoryRule): 'folder_gone' | DirectoryRefusal | undefined {
  const real = candidate.cwdExists ? fs.realpath(candidate.cwd) : undefined;
  return real === undefined ? 'folder_gone' : directoryRefusal(rule, candidate.recordedCwd ?? candidate.cwd, real);
}
