import { z } from 'zod';
import type { ReaderQuestion } from './types';
const confidence = z.enum(['low', 'medium', 'high']);
const title = z.string().max(60).nullable();
export const answerSchemas = {
  triage: z.strictObject({ work: z.enum(['review', 'fix', 'investigate', 'follow', 'ignore', 'unknown']), urgency: z.enum(['low', 'normal', 'high']), placement: z.string().min(1).max(200).nullable(), newFolderTitle: title, taskTitle: title, launch: z.enum(['task', 'none']), confidence }),
  locate: z.strictObject({ nodeIds: z.array(z.string().min(1).max(200)).max(5), confidence }),
  session_state: z.strictObject({ state: z.enum(['working', 'done', 'blocked', 'needs_user', 'failed', 'unknown']), next: z.enum(['none', 'review', 'merge', 'answer', 'restart', 'close']), confidence }),
  page_refs: z.strictObject({ refs: z.array(z.string().max(300)).max(10) }),
};
export type ValidAnswer = { [Q in ReaderQuestion]: { question: Q } & z.output<(typeof answerSchemas)[Q]> }[ReaderQuestion];
export const questionText: Record<ReaderQuestion, string> = {
  triage: 'Classify the work. Fields: work (review, fix, investigate, follow, ignore, unknown), urgency (low, normal, high), placement (a candidate id or null), newFolderTitle and taskTitle (strings of at most 60 characters or null), launch (task, none), confidence (low, medium, high).',
  locate: 'Find candidate nodes matching the phrase. Fields: nodeIds (at most 5 candidate ids), confidence (low, medium, high).',
  session_state: 'Classify the session. Fields: state (working, done, blocked, needs_user, failed, unknown), next (none, review, merge, answer, restart, close), confidence (low, medium, high).',
  page_refs: 'Find task references on the page. Fields: refs (at most 10 strings, each at most 300 characters, a GitHub pull request or Jira key).',
};
export const answerInstruction = 'Answer with one JSON object and nothing else';
