// Real-Claude check of test reports and the base check: a swarm with one Haiku worktree agent is started from the start
// dialog in a temporary vitest project. The base commit holds a test that fails on purpose, and the review policy names
// the check command (vitest with a JUnit report), the report path and a minimum test count. The worker adds a test file
// with one passing and one failing test. The script reports and checks what the app does with it:
//   - the base job is requested when the swarm starts, before the agent launches, and ends red on its second run;
//   - the changeset is captured; its check waits for the base job and, when the base is red and no job is open, requests
//     a job of its own that runs the check on the base once more without a confirm run, then reads the JUnit report of
//     the checkpoint;
//   - the failing tests are split into the one the base already has (known) and the one the agent added (new);
//   - the inbox holds the alert of the red base, and its actions are "Run base again", "Fix with an agent" and "Open log";
//   - the card of the changeset shows the counts, the lists and the base line, which names what started the newest job.
// The check runs under the isolation of the profile: it needs `srt` or a profile without the Bash sandbox, and the script
// says so when the base job ends `not_run`. Costs a few cents (model haiku, --max-budget-usd 0.25 per process, the worker
// and one reviewer; the project check starts no Claude process). Not part of `pnpm test` or `pnpm e2e`.
// Usage: pnpm build && node scripts/e2e-real-review-check.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchApp, sessionCwd, timeline, waitFor } from './lib/realClaude.mjs';
import { useTreeAndInboxLayout, waitForSwarmEnd } from './lib/realSwarm.mjs';

const IDENTITY = { GIT_AUTHOR_NAME: 'Agide test', GIT_AUTHOR_EMAIL: 'test.invalid', GIT_COMMITTER_NAME: 'Agide test', GIT_COMMITTER_EMAIL: 'test.invalid' };
const HAIKU = { model: 'haiku', effort: 'low' };
const PLANTED = 'planted failure';
const ADDED_PASSING = 'extra passes';
const ADDED_FAILING = 'extra fails';
const BASE_ALERT_ORIGIN = 'review:base';
const REVIEW_ITEM_ORIGIN = 'review:changeset';
const RED_ALERT_TEXT = 'The check fails on the base commit, also on a second run:';
const DECIDED_STATES = ['awaiting_human', 'accepted', 'sent_back', 'queued_for_budget', 'rejected'];
const ENDED_JOB_STATES = ['green', 'red', 'not_run', 'cancelled'];
// The line of the card ends with the words for what started the newest job of the pair.
const CARD_BASE_LINE = /^Base check: red, confirmed by a second run.* Started (when the swarm started|by a capture)\.$/;

// The project check runs the vitest of this app with the node that runs this script, so that the temporary project
// needs no install; the tests use the global test functions for the same reason.
const appRoot = new URL('..', import.meta.url).pathname;
const vitestEntry = join(appRoot, 'node_modules', 'vitest', 'vitest.mjs');
if (!existsSync(vitestEntry)) throw new Error(`vitest is not installed at ${vitestEntry}; install the dependencies of the app first`);
const CHECK_COMMAND = [process.execPath, vitestEntry, 'run', '--globals', '--reporter=default', '--reporter=junit', '--outputFile.junit=junit.xml'];

// The shared time limit is short for the app start, a worker, the project checks and a reviewer, so this script sets
// its own limit on the run log that the wait helpers read.
const TIME_LIMIT_MS = 480_000;
const log = timeline();
const logStarted = Date.now();
log.expired = () => Date.now() - logStarted > TIME_LIMIT_MS;
const result = { ok: false, timeline: log.entries };
const cwd = sessionCwd();
const scratch = mkdtempSync(join(tmpdir(), 'agide-real-check-'));
const repo = join(scratch, 'repo');
const taskBase = join(scratch, 'agide');
mkdirSync(join(repo, 'src'), { recursive: true });
mkdirSync(join(repo, 'tests'));
mkdirSync(join(repo, '.agide'));
const git = (...args) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
writeFileSync(join(repo, 'src', 'sum.mjs'), 'export const sum = (a, b) => a + b;\n');
writeFileSync(
  join(repo, 'tests', 'sum.test.mjs'),
  `import { sum } from '../src/sum.mjs';\n\ntest('adds', () => {\n  expect(sum(2, 3)).toBe(5);\n});\n\ntest('${PLANTED}', () => {\n  expect(sum(2, 2)).toBe(5);\n});\n`,
);
// retryLimit 0: the failing check goes to a person, so the worker never runs a second time.
const POLICY = { version: 1, retryLimit: 0, check: { command: CHECK_COMMAND, timeoutSeconds: 120, network: 'none', reports: { junit: ['junit.xml'] }, minTests: 2 } };
writeFileSync(join(repo, '.agide', 'review-policy.json'), `${JSON.stringify(POLICY, null, 2)}\n`);
git('add', '-A');
git('commit', '-q', '-m', 'base');
const baseCommit = git('rev-parse', 'HEAD');

const ADDED_FILE = `import { sum } from './src/sum.mjs';\n\ntest('${ADDED_PASSING}', () => {\n  expect(sum(1, 1)).toBe(2);\n});\n\ntest('${ADDED_FAILING}', () => {\n  expect(sum(1, 1)).toBe(3);\n});\n`;
const DEFINITION = {
  version: 1,
  goal: 'Add tests to the sum project',
  maxTier: 'small',
  repository: { path: repo, base: 'main' },
  budget: { usdTotal: 0.5, usdPerAgent: 0.25, maxTurnsPerMessage: 6, wallClockMinutes: 5 },
  agents: [
    {
      name: 'worker',
      role: 'mechanical',
      workspace: 'worktree',
      permissionMode: 'acceptEdits',
      prompt: `Create the file extra.test.mjs in the current working directory with exactly the text between the two lines of dashes, and change no other file. The second test fails on purpose. Use the Write tool and do not run any command. Then reply with the single sentence: I added two tests.\n-----\n${ADDED_FILE}-----`,
    },
  ],
};
result.definition = DEFINITION;

const profileRoot = join(scratch, 'root');
const run = await launchApp({ cwd, env: { AGIDE_TASK_BASE: taskBase, AGIDE_ROOT: profileRoot } });
const { invoke, page } = run;
const appLog = [];
for (const stream of [run.app.process().stdout, run.app.process().stderr]) stream?.on('data', (chunk) => appLog.push(...String(chunk).split('\n').filter((line) => /review|base/i.test(line))));
const names = (refs) => (refs ?? []).map((ref) => ref.name);
try {
  // Every tier is Haiku for this run, so the reviewer (tier strong by default) runs on Haiku too.
  const settingsFile = join(profileRoot, 'profiles', 'default', 'settings.json');
  await waitFor(log, 'the profile settings file', async () => {
    try {
      return readFileSync(settingsFile, 'utf8');
    } catch {
      return undefined;
    }
  });
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  writeFileSync(settingsFile, JSON.stringify({ ...settings, swarm: { ...(settings.swarm ?? {}), tiers: { strong: HAIKU, mid: HAIKU, small: HAIKU } } }, null, 2));
  const cap = await invoke('agents_settings_set', { maxConcurrentAppStarted: 2 });
  if (!cap.ok) throw new Error(`cap: ${JSON.stringify(cap)}`);
  await useTreeAndInboxLayout(run, join(profileRoot, 'profiles', 'default', 'data'));
  const folder = await invoke('ui_create_folder', { title: 'Real check' });
  if (!folder.ok) throw new Error(`folder: ${JSON.stringify(folder)}`);

  await page.getByRole('treeitem', { name: 'Real check', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New swarm…', exact: true }).click();
  await page.getByTestId('swarm-tab-json').click();
  await page.getByTestId('swarm-json').fill(JSON.stringify(DEFINITION));
  await page.getByTestId('swarm-start').click();
  await page.getByTestId('start-swarm-dialog').waitFor({ state: 'hidden' });
  log.mark('started from the dialog');
  const swarmId = (await invoke('swarm_list', {})).value.swarms[0].id;
  result.warnings = (await invoke('swarm_status', { swarmId })).value?.warnings;

  const baseStatus = async () => ((await invoke('review_base_status', { swarmId })).value?.pairs ?? []).find((pair) => pair.use === 'swarm');
  const row = (itemId) => page.locator(`[data-testid="inbox-row"][data-item-id="${itemId}"]`);
  const approvals = [];
  const answerApprovals = async () => {
    const open = ((await invoke('inbox_list', {})).value?.items ?? []).filter((item) => item.origin === 'swarm:can_use_tool' && item.state !== 'done');
    if (open.length === 0) return;
    await page.getByRole('tab', { name: 'Inbox' }).click();
    await row(open[0].id).click();
    const card = { message: await page.getByTestId('inbox-message').textContent() };
    await page.getByTestId('swarm-approval-allow').click();
    approvals.push(card);
    log.mark(`approval answered Allow on the card: ${card.message}`);
  };
  // `review_base_status` shows the newest job of the pair. The swarm-start job is followed by the job that the capture
  // requests on the red base, so every job seen is kept with the states it passed through.
  const jobs = new Map();
  let policyHash;
  const sampleBase = async () => {
    const entry = await baseStatus();
    policyHash ??= entry?.policyHash;
    const job = entry?.job;
    if (job === null || job === undefined) return;
    const seen = jobs.get(job.id) ?? { trigger: job.trigger, requestedAt: job.requestedAt, states: [] };
    jobs.set(job.id, seen);
    if (seen.states.at(-1) === job.state) return;
    seen.states.push(job.state);
    log.mark(`base job ${job.trigger} ${job.state}`);
  };
  const firstJob = () => [...jobs.values()][0];
  await sampleBase();
  await waitForSwarmEnd(run, log, swarmId, async () => {
    await sampleBase();
    await answerApprovals();
    const state = (await invoke('swarm_status', { swarmId })).value?.state;
    // A rate-limit event that is not `allowed` pauses every running swarm; the run cannot go on by itself.
    if (state === 'paused') throw new Error('the swarm paused');
  });
  await sampleBase();
  if (firstJob() === undefined) throw new Error('no base job was requested for the swarm');
  await waitFor(log, 'the swarm-start base job to end', async () => {
    await sampleBase();
    await answerApprovals();
    const first = firstJob();
    return first !== undefined && (ENDED_JOB_STATES.includes(first.states.at(-1)) || jobs.size > 1);
  });
  if (firstJob().states.at(-1) === 'not_run') {
    const verdict = ((await invoke('review_base_verdict', { repository: repo, base: baseCommit })).value ?? []).find((entry) => entry.policyHash === policyHash);
    throw new Error(`the base job did not run: ${verdict?.check?.notRunReason ?? 'no reason stored'}. The check needs srt or a profile without the Bash sandbox.`);
  }
  const startedAt = (await invoke('swarm_status', { swarmId })).value?.agents?.[0]?.startedAt;

  const peak = { processes: 0 };
  const changeset = await waitFor(log, 'the review to reach a decision', async () => {
    await sampleBase();
    await answerApprovals();
    const live = ((await invoke('agents_list', {})).value?.agents ?? []).filter((node) => node.state === 'running').length;
    peak.processes = Math.max(peak.processes, live);
    const newest = (await invoke('review_list', { swarmId, limit: 10 })).value?.changesets?.[0];
    return newest !== undefined && DECIDED_STATES.includes(newest.state) ? newest : undefined;
  });
  // The reviewer's cost arrives with its process end, which can follow the report by a few seconds.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !((await invoke('review_get', { changesetId: changeset.id })).value?.runs ?? []).every((entry) => entry.reportedUsd > 0)) await new Promise((resolve) => setTimeout(resolve, 500));
  await sampleBase();
  const pair = await baseStatus();
  const detail = (await invoke('review_get', { changesetId: changeset.id })).value;
  const checkpoint = detail.checks.filter((check) => check.target === 'checkpoint').at(-1);
  const baseRun = detail.checks.filter((check) => check.target === 'base').at(-1);
  const failures = detail.failures;
  const baseTests = baseRun?.tests ?? pair?.tests;
  result.baseJobs = [...jobs.entries()].map(([id, job]) => ({ id, trigger: job.trigger, requestedAt: job.requestedAt, states: job.states }));
  result.basePair = pair === undefined ? undefined : { state: pair.state, baseline: pair.baseline, tests: pair.tests, jobId: pair.job?.id, trigger: pair.job?.trigger, jobState: pair.job?.state, endedAt: pair.job?.endedAt };
  result.agentStartedAt = startedAt;
  result.approvals = approvals;
  result.changeset = { id: changeset.id, state: changeset.state, rung: changeset.rung, floor: changeset.floor, files: detail.files.map((file) => `${file.status} ${file.newPath ?? file.oldPath}`) };
  result.reasons = detail.reasons.map((reason) => `${reason.id} ${reason.minRung}${reason.hard ? ' hard' : ''}`);
  result.checkpoint = checkpoint === undefined ? undefined : { outcome: checkpoint.outcome, exitCode: checkpoint.exitCode, startedAt: checkpoint.startedAt, tests: checkpoint.tests };
  result.baseRun = baseRun === undefined ? undefined : { outcome: baseRun.outcome, startedAt: baseRun.startedAt, endedAt: baseRun.endedAt, tests: baseRun.tests };
  result.failures = failures === undefined ? undefined : { against: failures.against, baselineState: failures.baselineState, new: names(failures.new), known: names(failures.known), flaky: names(failures.flaky), fixed: names(failures.fixed), missing: failures.missing, truncated: failures.truncated };
  result.verdicts = ((await invoke('review_base_verdict', { repository: repo, base: baseCommit })).value ?? []).map((entry) => ({ state: entry.state, jobState: entry.job?.state, baseline: entry.baseline === undefined ? undefined : { state: entry.baseline.state, known: entry.baseline.known.length, flaky: entry.baseline.flaky.length, executed: entry.baseline.executed } }));
  result.runs = detail.runs.map((entry) => ({ attempt: entry.attempt, state: entry.state, failure: entry.failure, model: entry.model, reservedUsd: entry.reservedUsd, reportedUsd: entry.reportedUsd }));
  const status = (await invoke('swarm_status', { swarmId })).value;
  result.worker = status.agents.map((agent) => ({ state: agent.state, model: agent.model, turns: agent.turns, spendUsd: agent.spend.reportedUsd }))[0];
  result.budget = status.budget;

  // The inbox: the alert of the red base and the actions on it.
  const items = async () => (await invoke('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] })).value?.items ?? [];
  const alert = await waitFor(log, 'the inbox alert of the red base', async () => (await items()).find((item) => item.origin === BASE_ALERT_ORIGIN && item.payload?.swarmId === swarmId));
  result.alert = { message: alert.message, details: alert.details, urgency: alert.urgency, state: alert.state, payload: alert.payload };
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row(alert.id).click();
  await page.getByTestId('review-base-actions').waitFor();
  result.alertActions = await page.getByTestId('review-base-actions').locator('button').allTextContents();
  await page.getByTestId('review-base-log-toggle').click();
  const logView = await waitFor(log, 'the log of the base check', async () => {
    for (const id of ['review-base-log', 'review-base-log-empty', 'review-base-log-error']) {
      const node = page.getByTestId(id);
      if ((await node.count()) > 0) return { id, text: (await node.first().textContent()) ?? '' };
    }
    return undefined;
  });
  result.openLog = { shown: logView.id, text: logView.text.slice(-600), namesPlantedTest: logView.text.includes(PLANTED) };
  const draft = await invoke('review_base_fix_draft', { swarmId, commitId: baseCommit, policyHash });
  result.fixDraft = draft.ok ? { goal: draft.value.definition.goal, agents: draft.value.definition.agents?.map((agent) => ({ name: agent.name, workspace: agent.workspace, permissionMode: agent.permissionMode })) } : { error: draft.error };

  // The card of the changeset in the review pane.
  const reviewItem = (await items()).find((item) => item.origin === REVIEW_ITEM_ORIGIN && item.payload?.swarmId === swarmId);
  if (reviewItem === undefined) throw new Error('the changeset has no review item in the inbox');
  await row(reviewItem.id).click();
  await page.getByTestId('review-card-open').click();
  await page.locator(`[data-testid="review-changeset"][data-changeset="${changeset.id}"]`).waitFor();
  await waitFor(log, 'the base line of the card', async () => (await page.getByTestId('review-base-line').count()) > 0);
  const text = async (id) => ((await page.getByTestId(id).count()) > 0 ? ((await page.getByTestId(id).first().textContent()) ?? '').trim() : undefined);
  result.card = {
    counts: await text('review-test-counts'),
    baseLine: await text('review-base-line'),
    checkBase: await text('review-check-base'),
    lists: await page.locator('[data-testid="review-test-list"]').evaluateAll((nodes) =>
      nodes.map((node) => ({
        kind: node.getAttribute('data-kind'),
        heading: node.querySelector('[data-testid="review-test-list-heading"]')?.textContent ?? '',
        tests: [...node.querySelectorAll('[data-testid="review-test"] .review-test-name')].map((test) => test.textContent ?? ''),
      })),
    ),
  };
  const listed = (kind) => result.card.lists.find((entry) => entry.kind === kind)?.tests ?? [];

  const gate = await invoke('swarm_merge', { swarmId, dryRun: true });
  result.mergeGate = gate.ok ? { open: true, merged: gate.value.merged.map((entry) => entry.agent) } : { open: false, error: gate.error };
  result.peakAppStartedRunning = peak.processes;
  result.reviewCostUsd = result.runs.reduce((sum, entry) => sum + entry.reportedUsd, 0);

  const first = firstJob();
  result.checks = {
    baseJobRequestedAtSwarmStart: first.trigger === 'swarm_start',
    baseJobRequestedBeforeTheAgentLaunched: startedAt !== undefined && Date.parse(first.requestedAt) <= Date.parse(startedAt),
    baseJobConfirmedItsFirstRun: first.states.includes('confirming'),
    baseJobEndedRed: first.states.at(-1) === 'red' || (first.states.at(-1) === 'confirming' && jobs.size > 1),
    newestBaseJobIsFromTheSwarmStartOrACapture: ['swarm_start', 'capture'].includes(pair?.job?.trigger) && ENDED_JOB_STATES.includes(pair.job.state) && pair.state === 'red',
    baseRunFailedOnThePlantedTest: baseRun?.outcome === 'failed' && baseTests?.status === 'parsed' && baseTests.executed === 2 && baseTests.failed === 1,
    baselineKnowsThePlantedTest: pair?.baseline === 'red' && names(failures?.known).includes(PLANTED),
    baseJobEndedBeforeTheCheckpointRan: checkpoint !== undefined && baseRun !== undefined && Date.parse(baseRun.endedAt) <= Date.parse(checkpoint.startedAt),
    changesetCapturedTheAddedFile: result.changeset.files.some((file) => file.endsWith('extra.test.mjs')),
    checkpointReportParsed: checkpoint?.tests?.status === 'parsed' && checkpoint.tests.source === 'junit' && checkpoint.tests.executed === 4 && checkpoint.tests.failed === 2,
    checkpointFailed: checkpoint?.outcome === 'failed',
    failuresComparedWithTheBaseline: failures?.against === 'baseline',
    plantedFailureIsKnown: names(failures?.known).includes(PLANTED) && !names(failures?.new).includes(PLANTED),
    addedFailureIsNew: names(failures?.new).includes(ADDED_FAILING) && !names(failures?.known).includes(ADDED_FAILING),
    alertWasPosted: alert.message.startsWith(RED_ALERT_TEXT) && alert.payload?.swarmId === swarmId,
    alertOffersTheThreeActions: ['Run base again', 'Fix with an agent', 'Open log'].every((label) => result.alertActions.includes(label)),
    openLogShowedTheOutput: logView.id === 'review-base-log',
    fixDraftIsAWorktreeAgent: draft.ok && draft.value.definition.agents?.length === 1 && draft.value.definition.agents[0].workspace === 'worktree',
    cardShowsTheCounts: /^Tests: 4 ran, 2 failed, 0 skipped/.test(result.card.counts ?? ''),
    cardListsTheKnownFailure: listed('known').includes(PLANTED),
    cardListsTheNewFailure: listed('new').includes(ADDED_FAILING),
    cardShowsTheRedBaseLine: CARD_BASE_LINE.test(result.card.baseLine ?? ''),
    cardNamesWhatStartedTheNewestJob: result.card.baseLine?.endsWith(pair?.job?.trigger === 'capture' ? 'Started by a capture.' : 'Started when the swarm started.') === true,
  };
  result.failedChecks = Object.entries(result.checks).filter(([, passed]) => !passed).map(([name]) => name);
  result.ok = result.failedChecks.length === 0;
} catch (error) {
  result.error = String(error);
  try {
    result.inbox ??= ((await invoke('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] })).value?.items ?? []).map((item) => ({ kind: item.kind, origin: item.origin, message: item.message, details: item.details, state: item.state }));
    const swarms = (await invoke('swarm_list', {})).value?.swarms ?? [];
    if (swarms[0] !== undefined) {
      result.swarmAtError = (await invoke('swarm_status', { swarmId: swarms[0].id })).value?.agents.map((agent) => ({ state: agent.state, reason: agent.reason, spendUsd: agent.spend.reportedUsd, model: agent.model }));
      result.baseAtError = (await invoke('review_base_status', { swarmId: swarms[0].id })).value;
    }
  } catch {
    // The window is gone.
  }
} finally {
  result.appLog = appLog.slice(0, 40);
  result.seconds = log.elapsed();
  await run.app.close();
  // A reviewer checkout is read-only; one the app did not remove is reported and then made writable to remove it.
  const runsDir = join(taskBase, 'review-runs');
  result.reviewerCheckoutsLeft = existsSync(runsDir) ? readdirSync(runsDir) : [];
  execFileSync('chmod', ['-R', 'u+w', scratch]);
  rmSync(run.userData, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
  for (const entry of readdirSync(cwd)) rmSync(join(cwd, entry), { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
