import type { NodeId } from '../tree/types';
import type { SessionId } from '../session/types';
import type { AssistantCaller } from '../assistant/caller';
import type { KnownRef } from '../assistant/types';
import type { Urgency } from '../inbox/types';
import type { ServiceId } from '../browser/types';
export type ReaderQuestion = 'triage' | 'locate' | 'session_state' | 'page_refs';
export type ReaderSource =
  | { readonly kind: 'pull-request'; readonly ref: string }
  | { readonly kind: 'tab'; readonly leafId: NodeId }
  | { readonly kind: 'session'; readonly sessionId: SessionId };
export interface ReaderStartInput {
  readonly question: ReaderQuestion;
  readonly source?: ReaderSource;
  readonly candidates?: readonly NodeId[];
  readonly phrase?: string;
}
export type ReaderConfidence = 'low' | 'medium' | 'high';
export type ReaderFailureCode =
  | 'not_observable' | 'not_loaded' | 'page_changed' | 'source_unreadable' | 'gh_not_signed_in' | 'no_material'
  | 'no_cli' | 'timeout' | 'budget' | 'bad_output' | 'cancelled' | 'interrupted' | 'failed' | 'limit_reached';

export type ReaderAnswerView =
  | { readonly question: 'triage'; readonly work: 'review' | 'fix' | 'investigate' | 'follow' | 'ignore' | 'unknown';
      readonly urgency: Urgency; readonly placement: NodeId | null; readonly launch: 'task' | 'none';
      readonly hasNewFolderTitle: boolean; readonly hasTaskTitle: boolean; readonly confidence: ReaderConfidence }
  | { readonly question: 'locate'; readonly nodeIds: readonly NodeId[]; readonly confidence: ReaderConfidence }
  | { readonly question: 'session_state'; readonly state: 'working' | 'done' | 'blocked' | 'needs_user' | 'failed' | 'unknown';
      readonly next: 'none' | 'review' | 'merge' | 'answer' | 'restart' | 'close'; readonly confidence: ReaderConfidence }
  | { readonly question: 'page_refs'; readonly refs: readonly KnownRef[] };

export type ReaderView =
  | { readonly runId: string; readonly state: 'queued' | 'running' }
  | { readonly runId: string; readonly state: 'failed'; readonly code: ReaderFailureCode; readonly message: string }
  | { readonly runId: string; readonly state: 'done'; readonly truncated: boolean;
      readonly page?: { readonly service: ServiceId; readonly ref?: KnownRef }; readonly answer: ReaderAnswerView };

/** The stored answer of a finished triage run with its strings; for core/proposals, never part of a command's answer. */
export interface ReaderSuggestion {
  readonly runId: string;
  readonly readFrom: 'pull-request' | 'tab';
  readonly placement: NodeId | null;
  readonly newFolderTitle: string | null;
  readonly taskTitle: string | null;
  readonly launch: 'task' | 'none';
  readonly sourceRef?: string;
  readonly site?: string;
}

export interface ReaderService {
  start(input: ReaderStartInput, caller: AssistantCaller): { readonly runId: string };
  result(runId: string, waitSeconds: number, signal: AbortSignal | undefined): Promise<ReaderView>;
  suggestion(runId: string): ReaderSuggestion | undefined;
}
export type ReaderEvent = { readonly type: 'reader.done'; readonly runId: string; readonly state: 'done' | 'failed' };

export const READER_BUDGET_USD = 0.1;
export const READER_TIME_LIMIT_MS = 60_000;
export const READER_OUTPUT_MAX_BYTES = 64 * 1024;
export const READER_RESULT_MAX_CHARS = 8_192;
export const READER_MATERIAL_MAX_CHARS = 60_000;
export const READER_CANDIDATES_MAX = 300;

/** What a source gave, not yet cut to the limit of the prompt. */
export interface ReaderMaterial {
  readonly text: string;
  readonly truncated: boolean;                    // the source itself is cut
  readonly readRef?: string;                      // owner/repo#n or a Jira key, read by the app
  readonly page?: { readonly service: ServiceId; readonly site?: string };
}
/** Fetches the material of a source. `reader` stands in the access log of a tab. It throws nothing: the reason of a failure goes to the app log. When `signal` aborts, it answers `cancelled` once no process that it started runs. */
export type FetchMaterial = (source: ReaderSource, reader: { readonly sessionId: SessionId; readonly folderId: NodeId }, signal: AbortSignal) => Promise<{ readonly ok: true; readonly material: ReaderMaterial } | { readonly ok: false; readonly code: ReaderFailureCode }>;

export const READER_FAILURE_TEXT: Readonly<Record<ReaderFailureCode, string>> = {
  not_observable: 'Agents may not read this tab: its observation is off, its address is blocked, it is a chat, or it shows a password or a window of an extension.',
  not_loaded: 'The tab shows no loaded page. Show it with assistant_focus, then start the reader again.',
  page_changed: 'The tab went to another address during the read. Start the reader again.',
  source_unreadable: 'The app could not read the source. The user finds the reason in the app log.',
  gh_not_signed_in: 'The GitHub command line tool is not signed in.',
  no_material: 'The source holds no text to read.',
  no_cli: 'The app finds no Claude command line tool that it may start.',
  timeout: 'The reader reached its time limit.',
  budget: 'The reader reached its budget.',
  bad_output: 'The answer of the reader has another form than the app asked for.',
  cancelled: 'The run ended with the session that started it.',
  interrupted: 'The app quit during the run.',
  limit_reached: "When the turn of the run came, the daily estimate of the readers or of the assistant is used up, so it did not start.",
  failed: 'The reader ended with an error. The user finds the reason in the app log.',
};
