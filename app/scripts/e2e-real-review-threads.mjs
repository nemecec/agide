// Real-Claude check of review threads: a swarm with one Haiku worktree agent writes a small file in a temporary git
// repository. Once its changeset waits for a person, the script makes a line thread on one line of the new file and a
// file thread on the file, and sends the changeset back with the threads. The agent runs again and answers the threads
// by id through report_outcome. The script checks that the second changeset changed the commented line and the top of
// the file, and that both threads hold an agent reply. It reads the process list every 200 ms and checks every Claude
// process below the app that it sees. A subcommand of the CLI that starts no session (`auth`) passes. Every other one
// needs, at every occurrence of each flag, model Haiku, --max-budget-usd at most 0.25 and --setting-sources user, and
// --strict-mcp-config; every file after every --mcp-config must name only the app's server on the loopback address
// (under its two names, `app` and `agide-browser`). At least
// one launch of the worker and one of the reviewer must be seen. Costs a few cents. Not part of `pnpm test` or
// `pnpm e2e`.
// Usage: pnpm build && node scripts/e2e-real-review-threads.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { launchApp, sessionCwd, timeline } from './lib/realClaude.mjs';
import { useTreeAndInboxLayout } from './lib/realSwarm.mjs';

const IDENTITY = { GIT_AUTHOR_NAME: 'Agide test', GIT_AUTHOR_EMAIL: 'test.invalid', GIT_COMMITTER_NAME: 'Agide test', GIT_COMMITTER_EMAIL: 'test.invalid' };
const HAIKU = { model: 'haiku', effort: 'low' };
const LIMIT_MS = 10 * 60_000;
const WAITING = 'awaiting_human';
const FIRST_TEXT = ['export const rate = 0.2;', 'export const discount = (p: number): number => p * (1 - rate);', "export const label = 'sale';"];
// No check command, raised to rung C so that the person decides whatever the reviewer says, and a cheap reviewer.
const POLICY = { version: 1, retryLimit: 0, rungs: { 'check.none': 'C' }, reviewer: { usdPerRun: 0.25, maxTurns: 3, timeoutMinutes: 2 } };

const log = timeline();
const result = { ok: false, timeline: log.entries };
const cwd = sessionCwd();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, probe) {
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (log.elapsed() * 1000 > LIMIT_MS) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

/** A Claude process: the CLI binary, the CLI script run by node, or any process that speaks stream-json. */
const isClaude = (args) => basename(args[0] ?? '') === 'claude' || /\/claude(-code)?\/cli\.m?js$/.test(args[1] ?? '') || args.join(' ').includes('--output-format stream-json');
/** The MCP servers of the app: the app server and its browser endpoint, both on the loopback address. */
const APP_SERVERS = new Set(['app', 'agide-browser']);
const onLoopback = (url) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url ?? '');
/** Subcommands of the CLI that the app runs and that start no session. */
const NO_SESSION_SUBCOMMANDS = new Set(['auth']);

/** The value after every occurrence of a flag. */
const valuesOf = (args, flag) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
/** Every value after every `--mcp-config`, up to the next token that starts with `-`. */
function mcpConfigsOf(args) {
  const values = [];
  args.forEach((arg, index) => {
    if (arg !== '--mcp-config') return;
    for (let next = index + 1; next < args.length && !args[next].startsWith('-'); next += 1) values.push(args[next]);
  });
  return values;
}

/** What the check needs of one launch; `readFile` reads an MCP config file and throws when it cannot. */
function launchFacts(args, readFile) {
  const start = basename(args[0] ?? '') === 'claude' ? 1 : 2;
  const configs = mcpConfigsOf(args);
  let mcpServers;
  try {
    mcpServers = configs.length === 0 ? undefined : configs.flatMap((file) => Object.entries(JSON.parse(readFile(file)).mcpServers ?? {}).map(([name, entry]) => ({ name, loopback: onLoopback(entry?.url) })));
  } catch {
    mcpServers = undefined;
  }
  return {
    command: args.slice(0, start + 1).map((arg) => basename(arg)).join(' '),
    // A subcommand of the CLI (`claude auth status` for the plan indicator) starts no session and calls no model.
    subcommand: /^[a-z]/.test(args[start] ?? '') ? args[start] : undefined,
    role: valuesOf(args, '--allowedTools').some((value) => (value ?? '').includes('report_review')) ? 'reviewer' : 'worker',
    models: valuesOf(args, '--model'),
    maxBudgetsUsd: valuesOf(args, '--max-budget-usd').map(Number),
    settingSources: valuesOf(args, '--setting-sources'),
    strictMcpConfig: args.includes('--strict-mcp-config'),
    mcpServers,
  };
}

/** Every occurrence of every flag has to keep the rule. */
const flagsHold = (entry) =>
  entry.subcommand !== undefined
    ? NO_SESSION_SUBCOMMANDS.has(entry.subcommand)
    : entry.models.length > 0 &&
      entry.models.every((model) => /haiku/i.test(model ?? '')) &&
      entry.maxBudgetsUsd.length > 0 &&
      entry.maxBudgetsUsd.every((usd) => Number.isFinite(usd) && usd <= 0.25) &&
      entry.settingSources.length > 0 &&
      entry.settingSources.every((value) => value === 'user') &&
      entry.strictMcpConfig &&
      entry.mcpServers !== undefined &&
      entry.mcpServers.some((server) => server.name === 'app') &&
      entry.mcpServers.every((server) => APP_SERVERS.has(server.name) && server.loopback);

// The launch flags of every Claude process below the app, read from the process list while the run goes on.
const launches = new Map();
function recordLaunches(appPid) {
  let rows;
  try {
    rows = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length > 2);
  } catch {
    return;
  }
  const below = new Set([String(appPid)]);
  for (let grown = true; grown; ) {
    grown = false;
    for (const [pid, ppid] of rows) {
      if (below.has(ppid) && !below.has(pid)) {
        below.add(pid);
        grown = true;
      }
    }
  }
  for (const [pid, , ...args] of rows) {
    if (!below.has(pid) || launches.has(pid) || !isClaude(args)) continue;
    launches.set(pid, launchFacts(args, (file) => readFileSync(file, 'utf8')));
  }
}

// Made inside `try`, so that the cleanup in `finally` covers a failure while they are made.
let scratch;
let run;
let swarmId;
let sampler;
try {
  scratch = mkdtempSync(join(tmpdir(), 'agide-real-threads-'));
  const repo = join(scratch, 'repo');
  const taskBase = join(scratch, 'agide');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# Shop\n');
  mkdirSync(join(repo, '.agide'));
  writeFileSync(join(repo, '.agide', 'review-policy.json'), `${JSON.stringify(POLICY)}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const definition = {
    version: 1,
    goal: 'Add a discount',
    maxTier: 'small',
    repository: { path: repo, base: 'main' },
    budget: { usdTotal: 0.6, usdPerAgent: 0.25, maxTurnsPerMessage: 8, wallClockMinutes: 10 },
    agents: [
      {
        name: 'worker',
        role: 'mechanical',
        workspace: 'worktree',
        permissionMode: 'acceptEdits',
        prompt: `Create the file discount.ts in the current working directory with exactly these three lines:\n${FIRST_TEXT.join('\n')}\nUse the Write tool. Do not run any command. Then reply with the single sentence: I added a discount.`,
      },
    ],
  };
  result.definition = definition;

  const profileRoot = join(scratch, 'root');
  run = await launchApp({ cwd, env: { AGIDE_TASK_BASE: taskBase, AGIDE_ROOT: profileRoot } });
  const { invoke, page } = run;
  const appPid = run.app.process().pid;
  sampler = setInterval(() => recordLaunches(appPid), 200);
  const value = async (id, input) => {
    const answer = await invoke(id, input);
    if (!answer.ok) throw new Error(`${id}: ${JSON.stringify(answer.error)}`);
    return answer.value;
  };

  // Every tier is Haiku for this run, so the reviewer (tier strong by default) runs on Haiku too.
  const settingsFile = join(profileRoot, 'profiles', 'default', 'settings.json');
  await until('the profile settings file', async () => {
    try {
      return readFileSync(settingsFile, 'utf8');
    } catch {
      return undefined;
    }
  });
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  writeFileSync(settingsFile, JSON.stringify({ ...settings, swarm: { ...(settings.swarm ?? {}), tiers: { strong: HAIKU, mid: HAIKU, small: HAIKU } } }, null, 2));
  await value('agents_settings_set', { maxConcurrentAppStarted: 2 });
  await useTreeAndInboxLayout(run, join(profileRoot, 'profiles', 'default', 'data'));
  const folder = await value('ui_create_folder', { title: 'Real threads' });
  ({ swarmId } = await value('swarm_start', { parentFolderId: folder.id, definition }));
  log.mark('swarm started');

  const approvals = [];
  const tick = async () => {
    const open = ((await invoke('inbox_list', {})).value?.items ?? []).filter((item) => item.origin === 'swarm:can_use_tool' && item.state !== 'done');
    if (open.length > 0) {
      await page.getByRole('tab', { name: 'Inbox' }).click();
      await page.getByTestId('inbox-row').first().click();
      approvals.push(await page.getByTestId('inbox-message').textContent());
      await page.getByTestId('swarm-approval-allow').click();
      log.mark('approval answered Allow');
    }
    if ((await invoke('swarm_status', { swarmId })).value?.state === 'paused') throw new Error('the swarm paused');
  };
  const changesetWaiting = (skip) =>
    until('a changeset that waits for the person', async () => {
      await tick();
      const newest = (await value('review_list', { swarmId, limit: 10 })).changesets.find((entry) => !skip.includes(entry.id));
      if (newest === undefined) return undefined;
      if (['accepted', 'rejected'].includes(newest.state)) throw new Error(`the changeset ended as ${newest.state}`);
      return newest.state === WAITING ? newest : undefined;
    });

  const first = await changesetWaiting([]);
  log.mark(`first changeset ${first.id} waits at rung ${first.rung}`);
  const firstDetail = await value('review_get', { changesetId: first.id });
  const fileIndex = firstDetail.files.findIndex((file) => (file.newPath ?? file.oldPath) === 'discount.ts');
  if (fileIndex < 0) throw new Error(`no discount.ts in ${JSON.stringify(firstDetail.files.map((file) => file.newPath ?? file.oldPath))}`);
  const firstText = await value('review_file_text', { changesetId: first.id, file: fileIndex, side: 'new' });
  const rateLine = String(firstText.text ?? '').split('\n').findIndex((line) => line.includes('rate =')) + 1;
  if (rateLine < 1) throw new Error(`the agent wrote no rate line: ${firstText.text}`);
  result.firstText = firstText.text;

  const lineThread = await value('review_thread', {
    action: 'create',
    changesetId: first.id,
    anchor: { level: 'line', file: fileIndex, side: 'new', startLine: rateLine, endLine: rateLine },
    body: 'The rate must be 0.1, not 0.2. Change this line.',
  });
  const fileThread = await value('review_thread', {
    action: 'create',
    changesetId: first.id,
    anchor: { level: 'file', file: fileIndex },
    body: 'Add a first line to this file: a comment that says the file holds the shop discount.',
  });
  log.mark(`threads ${lineThread.id} (line ${rateLine}) and ${fileThread.id} (file)`);
  const current = await value('review_get', { changesetId: first.id });
  const preview = await value('review_send_back', { changesetId: first.id, expectedHash: current.changeset.contentHash, message: 'Change the file as the threads ask.', preview: true });
  result.sendBackText = preview.preview.text;
  await value('review_send_back', { changesetId: first.id, expectedHash: current.changeset.contentHash, message: 'Change the file as the threads ask. Then call report_outcome and answer each thread by its id in the field replies.' });
  log.mark('sent back with the threads');

  const second = await changesetWaiting([first.id]);
  log.mark(`second changeset ${second.id} waits at rung ${second.rung}`);
  const secondDetail = await value('review_get', { changesetId: second.id });
  const secondIndex = secondDetail.files.findIndex((file) => (file.newPath ?? file.oldPath) === 'discount.ts');
  const secondText = secondIndex < 0 ? undefined : (await value('review_file_text', { changesetId: second.id, file: secondIndex, side: 'new' })).text;
  result.secondText = secondText;
  const secondLines = String(secondText ?? '').split('\n');

  const threads = new Map();
  for (const detail of [await value('review_get', { changesetId: first.id }), secondDetail]) for (const thread of detail.threads ?? []) threads.set(thread.id, thread);
  const replies = (id) => (threads.get(id)?.messages ?? []).filter((message) => message.author === 'agent');
  result.threads = [...threads.values()].map((thread) => ({ id: thread.id, level: thread.anchor.level, anchorState: thread.anchorState, state: thread.state, messages: thread.messages.map((message) => `${message.author} ${message.state}${message.replyState ? ` ${message.replyState}` : ''}: ${message.body}`) }));
  result.claim = secondDetail.changeset.claim;
  const status = (await invoke('swarm_status', { swarmId })).value;
  result.worker = status?.agents.map((agent) => ({ state: agent.state, model: agent.model, turns: agent.turns, spendUsd: agent.spend.reportedUsd }))[0];
  result.budget = status?.budget;
  result.approvals = approvals;
  recordLaunches(appPid);
  result.launches = [...launches.values()];

  const checks = {
    rateChanged: secondLines.some((line) => /rate\s*=\s*0\.1\b/.test(line)) && !secondLines.some((line) => /rate\s*=\s*0\.2\b/.test(line)),
    commentAdded: /^\s*(\/\/|\/\*)/.test(secondLines[0] ?? ''),
    lineThreadReplied: replies(lineThread.id).length > 0,
    fileThreadReplied: replies(fileThread.id).length > 0,
    workerLaunchSeen: result.launches.some((entry) => entry.subcommand === undefined && entry.role === 'worker'),
    reviewerLaunchSeen: result.launches.some((entry) => entry.subcommand === undefined && entry.role === 'reviewer'),
    launchFlags: result.launches.every(flagsHold),
  };
  result.reviewerLaunchesSeen = result.launches.filter((entry) => entry.subcommand === undefined && entry.role === 'reviewer').length;
  result.checks = checks;
  result.ok = Object.values(checks).every(Boolean);
} catch (error) {
  result.error = String(error);
  result.launches ??= [...launches.values()];
  try {
    if (run !== undefined && swarmId !== undefined) {
      result.swarmAtError = (await run.invoke('swarm_status', { swarmId })).value?.agents.map((agent) => ({ state: agent.state, reason: agent.reason, spendUsd: agent.spend.reportedUsd }));
      result.changesetsAtError = (await run.invoke('review_list', { swarmId, limit: 10 })).value?.changesets.map((entry) => `${entry.id} ${entry.state} ${entry.rung}`);
    }
  } catch {
    // The window is gone.
  }
} finally {
  // Each step on its own, so that one that throws leaves the others and the report.
  const step = async (what, action) => {
    try {
      await action();
    } catch (error) {
      (result.cleanupErrors ??= []).push(`${what}: ${String(error)}`);
    }
  };
  if (sampler !== undefined) clearInterval(sampler);
  if (run !== undefined && swarmId !== undefined) await step('stop the swarm', () => run.invoke('swarm_stop', { swarmId }));
  result.seconds = log.elapsed();
  if (run !== undefined) {
    await step('close the app', () => run.app.close());
    await step('remove the data directory', () => rmSync(run.userData, { recursive: true, force: true }));
  }
  if (scratch !== undefined) {
    // A reviewer checkout is read-only; it is made writable to remove it.
    await step('make the scratch directory writable', () => execFileSync('chmod', ['-R', 'u+w', scratch]));
    await step('remove the scratch directory', () => rmSync(scratch, { recursive: true, force: true }));
  }
  await step('empty the session directory', () => {
    for (const entry of readdirSync(cwd)) rmSync(join(cwd, entry), { recursive: true, force: true });
  });
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
