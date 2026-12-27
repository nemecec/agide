import { z } from 'zod';
import { HIDDEN } from '../summary/summaryText';
import { parseTaskSource } from '../tasks/parseSource';
import { WAIT_SECONDS_MAX } from '../coord/types';
import { READER_CANDIDATES_MAX } from './types';
const id = z.string().min(1).max(200);
export const readerStartInput = z.strictObject({
  question: z.enum(['triage', 'locate', 'session_state', 'page_refs']),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('pull-request'), ref: z.string().min(1).max(300).refine(ref => parseTaskSource(ref).kind === 'pull-request') }),
    z.strictObject({ kind: z.literal('tab'), leafId: id }),
    z.strictObject({ kind: z.literal('session'), sessionId: id }),
  ]).exactOptional(),
  candidates: z.array(id).min(1).max(READER_CANDIDATES_MAX).refine(ids => new Set(ids).size === ids.length).exactOptional(),
  phrase: z.string().min(1).max(200).refine(text => !/[\n\r\u2028\u2029]/.test(text) && !HIDDEN.test(text)).exactOptional(),
}).superRefine((value, ctx) => {
  const kind = value.source?.kind;
  const valid = value.question === 'triage' ? kind === 'pull-request' || kind === 'tab' : value.question === 'page_refs' ? kind === 'tab' : value.question === 'session_state' ? kind === 'session' : kind === undefined;
  if (!valid) ctx.addIssue({ code: 'custom', message: 'The source does not fit the question' });
  if ((value.question === 'locate') !== (value.phrase !== undefined)) ctx.addIssue({ code: 'custom', message: 'Only locate requires a phrase' });
  if (value.candidates !== undefined && value.question !== 'triage' && value.question !== 'locate') ctx.addIssue({ code: 'custom', message: 'Candidates require triage or locate' });
});
export const readerResultInput = z.strictObject({ runId: z.string().min(1).max(64), waitSeconds: z.number().int().min(0).max(WAIT_SECONDS_MAX).default(0) });
