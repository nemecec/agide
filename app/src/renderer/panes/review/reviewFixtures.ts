import type { BaseJobRecord, BaseStatusEntry, BaseVerdictResult } from '../../../core/review/base/types';
import type { FailureSets, TestRef, TestRunSummary } from '../../../core/review/reports/types';
import type { AnchorSnapshot, ChangesetFile, ChangesetRecord, CheckRecord, Hunk, ReviewReport, ReviewRunRecord, StoredReason, ThreadMessage, ThreadRecord } from '../../../core/review/schemas';
import type { ChangesetDetail, ChangesetSummary } from '../../../core/review/types';

/** Builders of review views for the tests of the review UI. Hashes and ids are derived from a number. */
export const hex = (n: number, length = 64): string => n.toString(16).padStart(length, '0');
export const CHANGESET = 'cs_0000000000000001';
const T = '2026-11-21T10:00:00.000Z';

export const changesetRecord = (extra: Partial<ChangesetRecord> = {}): ChangesetRecord => ({
  id: CHANGESET,
  swarmId: 'sw1',
  agent: 'worker',
  sessionId: 'session-worker',
  seq: 1,
  attempt: 0,
  trigger: 'quiet-result',
  repoPath: 'repo',
  commonDir: 'repo/.git',
  baseCommit: hex(1, 40),
  headCommit: hex(2, 40),
  checkpointCommit: hex(3, 40),
  checkpointTree: hex(4, 40),
  contentHash: hex(5),
  policyHash: hex(6),
  patchPath: 'review/sw1/one.patch',
  fileCount: 2,
  added: 3,
  removed: 1,
  workerTier: 'mid',
  claim: { source: 'report_outcome', summary: 'Validated the signup form.', confidence: 'medium', testsRun: ['pnpm test'], unverified: ['browser behaviour'] },
  telemetry: { endState: 'done', turns: 2, retries: 0, denials: 0, deniedTools: [], toolErrors: 0, spendUsd: 0.2, backgroundStopped: 0 },
  state: 'awaiting_human',
  rung: 'C',
  floor: 'A',
  supersedes: null,
  mergedCommit: null,
  createdAt: T,
  updatedAt: T,
  ...extra,
});

export const fileRecord = (idx: number, path: string, extra: Partial<ChangesetFile> = {}): ChangesetFile => ({
  changesetId: CHANGESET,
  idx,
  status: 'M',
  oldPath: path,
  newPath: path,
  oldMode: '100644',
  newMode: '100644',
  oldBlob: hex(10 + idx, 40),
  newBlob: hex(20 + idx, 40),
  similarity: null,
  kind: 'text',
  added: 2,
  removed: 1,
  oddName: false,
  fileHash: hex(100 + idx),
  ...extra,
});

export const hunkRecord = (fileIdx: number, idx: number, body: string, extra: Partial<Hunk> = {}): Hunk => ({
  changesetId: CHANGESET,
  fileIdx,
  idx,
  oldStart: 10,
  oldLines: 3,
  newStart: 10,
  newLines: 4,
  section: null,
  body,
  hunkHash: hex(1000 + fileIdx * 100 + idx),
  ...extra,
});

export const BODY = ' keep\n-old line\n+new line\n+second line';

export const reasonRecord = (id: string, extra: Partial<StoredReason> = {}): StoredReason => ({
  changesetId: CHANGESET,
  id,
  subject: '',
  source: 'rule',
  evidence: {},
  minRung: 'C',
  hard: false,
  createdAt: T,
  ...extra,
});

export const checkRecord = (extra: Partial<CheckRecord> = {}): CheckRecord => ({
  id: 'chk1',
  changesetId: CHANGESET,
  target: 'checkpoint',
  commitId: hex(3, 40),
  policyHash: hex(6),
  command: ['pnpm', 'test'],
  outcome: 'passed',
  notRunReason: null,
  exitCode: 0,
  signal: null,
  durationMs: 1200,
  outputPath: null,
  outputTail: 'all green',
  truncated: false,
  startedAt: T,
  endedAt: T,
  ...extra,
});

export const runRecord = (extra: Partial<ReviewRunRecord> = {}): ReviewRunRecord => ({
  id: 'run1',
  changesetId: CHANGESET,
  attempt: 1,
  sessionId: 'session-reviewer',
  model: 'sonnet',
  effort: 'medium',
  promptVersion: 'v1',
  state: 'reported',
  failure: null,
  pid: null,
  reservedUsd: 0.2,
  reportedUsd: 0.1,
  rejectedCalls: 0,
  queuedAt: T,
  startedAt: T,
  endedAt: T,
  ...extra,
});

export const reportRecord = (extra: Partial<ReviewReport> = {}): ReviewReport => ({
  id: 'rep1',
  runId: 'run1',
  changesetId: CHANGESET,
  verdict: 'revise',
  escalateTo: null,
  claimCheck: 'partly',
  summary: 'The validation misses an empty name.',
  findings: [{ idx: 0, fileIdx: 0, side: 'new', line: 11, hunkHash: hex(1000), onChangedLine: true, severity: 'major', title: 'Empty name accepted', body: 'Add a check.' }],
  droppedFindings: 0,
  receivedAt: T,
  ...extra,
});

export interface ThreadFixture {
  readonly id?: string;
  readonly changesetId?: string;
  readonly anchoredIn?: string;
  readonly level?: 'line' | 'file' | 'changeset';
  readonly fileIdx?: number;
  readonly side?: 'new' | 'old';
  readonly startLine?: number;
  readonly endLine?: number;
  readonly hunkHash?: string;
  readonly body?: string;
  /** The state of the first message; the thread is a draft while it is one, open after a sent one, resolved when `resolved` is set. */
  readonly state?: 'draft' | 'sent';
  readonly sentIn?: string | null;
  readonly resolved?: boolean;
  readonly anchorState?: ThreadRecord['anchorState'];
  readonly messages?: ThreadRecord['messages'];
  readonly snapshot?: ThreadRecord['snapshot'];
  readonly previousSnapshot?: ThreadRecord['previousSnapshot'];
}

export const userMessage = (extra: Partial<ThreadMessage> = {}): ThreadMessage => ({ id: 'tm_000000000001', author: 'user', sessionId: null, body: 'Why not trim first?', replyState: null, state: 'draft', sentIn: null, createdAt: T, ...extra });

export const agentMessage = (extra: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: 'tm_000000000002',
  author: 'agent',
  sessionId: 'session-worker',
  body: 'I trimmed the name first.',
  replyState: 'done',
  state: 'received',
  sentIn: null,
  createdAt: T,
  ...extra,
});

/** A thread on one line of `src/form.ts` with one user message; `level` picks a file or changeset thread instead. */
export const threadRecord = (extra: ThreadFixture = {}): ThreadRecord => {
  const id = extra.id ?? 'th_000000000001';
  const level = extra.level ?? 'line';
  const sent = extra.state === 'sent';
  const anchor: ThreadRecord['anchor'] =
    level === 'changeset'
      ? { level: 'changeset' }
      : level === 'file'
        ? { level: 'file', filePath: 'src/form.ts', fileIdx: extra.fileIdx ?? 0 }
        : {
            level: 'line',
            filePath: 'src/form.ts',
            fileIdx: extra.fileIdx ?? 0,
            side: extra.side ?? 'new',
            startLine: extra.startLine ?? 11,
            endLine: extra.endLine ?? extra.startLine ?? 11,
            hunkHash: extra.hunkHash === '' ? null : (extra.hunkHash ?? hex(1000)),
          };
  const messages = extra.messages ?? [userMessage({ body: extra.body ?? 'Why not trim first?', state: sent ? 'sent' : 'draft', sentIn: sent ? (extra.sentIn ?? 'd1') : null })];
  return {
    id,
    scope: 'sw1/worker',
    changesetId: extra.changesetId ?? CHANGESET,
    anchoredIn: extra.anchoredIn ?? CHANGESET,
    anchor,
    snapshot: extra.snapshot ?? { version: 1, context: 'none' },
    ...(extra.previousSnapshot === undefined ? {} : { previousSnapshot: extra.previousSnapshot }),
    anchorState: extra.anchorState ?? 'current',
    state: extra.resolved === true ? 'resolved' : messages.some((message) => message.state === 'draft') && !messages.some((message) => message.state !== 'draft') ? 'draft' : 'open',
    messages,
    createdAt: T,
    updatedAt: T,
    resolvedAt: extra.resolved === true ? T : null,
  };
};

/** The context of a line thread: three lines of `src/form.ts` with the middle one selected. */
export const snapshotRecord = (extra: Partial<AnchorSnapshot> = {}): AnchorSnapshot => ({
  version: 1,
  baseCommit: hex(1, 40),
  checkpointCommit: hex(3, 40),
  ref: `refs/agide/review/${CHANGESET}`,
  path: 'src/form.ts',
  side: 'new',
  startLine: 11,
  endLine: 11,
  hunkHeader: '@@ -10,3 +10,4 @@ function save',
  lines: [
    { number: 10, mark: ' ', text: 'keep', selected: false },
    { number: 11, mark: '+', text: 'new line', selected: true },
    { number: 12, mark: '+', text: 'second line', selected: false },
  ],
  wholeHunk: true,
  elided: 0,
  symbol: { name: 'save', kind: 'function', line: 9, how: 'lexical' },
  selectedSha256: hex(9),
  ...extra,
});

export function detailFixture(extra: Partial<ChangesetDetail> & { readonly seenHunks?: readonly string[] } = {}): ChangesetDetail {
  const { seenHunks = [], ...rest } = extra;
  const files = rest.files ?? [fileRecord(0, 'src/form.ts'), fileRecord(1, 'src/rules.ts')];
  return {
    changeset: changesetRecord(),
    files,
    reasons: [reasonRecord('size.large')],
    checks: [checkRecord()],
    runs: [runRecord()],
    decisions: [],
    threads: [],
    seen: {
      summaryHash: hex(7),
      summary: false,
      files: files.map((file) => ({ idx: file.idx, seen: false, unseenHunks: 1 })),
      hunks: [...seenHunks],
    },
    ...rest,
  };
}

export const summaryRecord = (extra: Partial<ChangesetSummary> = {}): ChangesetSummary => ({
  id: CHANGESET,
  swarmId: 'sw1',
  agent: 'worker',
  seq: 1,
  state: 'awaiting_human',
  rung: 'C',
  floor: 'A',
  reasonCount: 1,
  checkOutcome: 'passed',
  fileCount: 2,
  added: 3,
  removed: 1,
  contentHash: hex(5),
  merged: false,
  createdAt: T,
  updatedAt: T,
  ...extra,
});

/** The counts of a parsed JUnit report with two failures among ten tests. */
export const testSummary = (extra: Partial<TestRunSummary> = {}): TestRunSummary => ({ source: 'junit', status: 'parsed', refusal: null, files: 1, bytes: 1_000, executed: 10, passed: 8, failed: 2, skipped: 1, ...extra });

const fnv = (text: string): number => {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  return hash;
};

/** A test of a failure set; its key is derived from the suite and the name, as the real key is derived from the tool, suite and name. */
export const testRef = (name: string, extra: Partial<TestRef> = {}): TestRef => ({
  key: Array.from({ length: 8 }, (_, part) => fnv(`${String(part)}:${extra.suite ?? 'FormTest'}:${name}`).toString(16).padStart(8, '0')).join(''),
  suite: 'FormTest',
  name,
  message: null,
  ...extra,
});

export const failureSets = (extra: Partial<FailureSets> = {}): FailureSets => ({ against: 'baseline', baselineState: 'red', new: [], known: [], flaky: [], fixed: [], missing: 0, truncated: false, ...extra });

export const baseJob = (extra: Partial<BaseJobRecord> = {}): BaseJobRecord => ({
  id: 'bjob_0000000000000001',
  swarmId: 'sw1',
  commitId: hex(1, 40),
  policyHash: hex(6),
  trigger: 'swarm_start',
  state: 'green',
  checkIds: ['chk_base_1'],
  requestedAt: T,
  endedAt: T,
  ...extra,
});

/** The pair of the fixture changeset's base commit and policy in the result of `review_base_status`, with the job of the same state. */
export const baseEntry = (extra: Partial<BaseStatusEntry> = {}): BaseStatusEntry => {
  const state = extra.state ?? 'green';
  const jobState = state === 'pending' ? 'running' : state === 'unknown' ? undefined : state;
  return {
    commitId: hex(1, 40),
    policyHash: hex(6),
    use: 'changeset',
    state,
    job: jobState === undefined ? null : { id: 'bjob_0000000000000001', state: jobState, trigger: 'swarm_start', requestedAt: T, endedAt: state === 'pending' ? null : T },
    tests: null,
    baseline: 'none',
    ...extra,
  };
};

/** One entry of `review_base_verdict` for the fixture changeset's base commit and policy. */
export const baseVerdict = (extra: Partial<BaseVerdictResult[number]> = {}): BaseVerdictResult[number] => ({
  state: 'green',
  job: baseJob(),
  check: undefined,
  baseline: undefined,
  policyHash: hex(6),
  ...extra,
});
