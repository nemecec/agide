// Real-CLI checks of the `http` hook transport (0043 section 4.1, 0046 decision 1). Runs the claude CLI in `-p`
// stream-json mode, one process at a time, in an empty temporary directory, against a hook receiver and a second
// probe listener on loopback. Cases:
//   port          the CLI's Bash sandbox with only `127.0.0.1:<receiver port>` allowed: do the hooks arrive with no
//                 sandbox network prompt, does a sandboxed command reach the receiver's port, and does it fail to reach
//                 the probe listener on another loopback port through the sandbox proxy, by a direct connect and as `localhost`
//   empty         the Bash sandbox with an empty allow list: the same commands, `localhost:<probe port>` included
//   host          the Bash sandbox with `127.0.0.1` allowed (the host form): which loopback ports a sandboxed command reaches
//   merge         `127.0.0.1:<third port>` allowed by the project settings and `127.0.0.1:<receiver port>` by the
//                 `--settings` file: does the file's list add to the other source's list or replace it
//   removal       the `SessionStart` command hook removes the settings file: do the later hooks still fire (`-p`)
//   removal-tui   the same in the interactive TUI, run in a PTY
//   hold-tui      the TUI with a PermissionRequest held HOLD_SECONDS (default 900, the default wait of 15 minutes) under an
//                 entry timeout 60 seconds longer, then allowed: does the tool run
//   app           the settings file as the app's own `launchSettings` writes it (loaded from the sources through vite):
//                 command hooks into the hook directory for SessionStart and SessionEnd, the `http` entries with the
//                 app's timeouts, a contribution's PreToolUse command beside the `http` PreToolUse entry, the profile's
//                 Bash sandbox with the loopback entry: does each kind of hook arrive, with no sandbox network prompt
// The port form of the loopback entry counts only when `port` passes every check and `empty` refuses `localhost`.
// Costs a few cents (model haiku, --max-budget-usd 0.25 per `-p` call; the TUI cases take no budget flag, which the
// CLI accepts only with -p, and stop after one prompt). Not part of `pnpm test` or `pnpm e2e`.
// Usage: node scripts/e2e-real-claude-hooks.mjs [case ...]   (WORK_ROOT sets the temporary root; CLAUDE_BIN the CLI)
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.WORK_ROOT ?? '/tmp/agide-real-claude-hooks';
const CLAUDE = process.env.CLAUDE_BIN ?? 'claude';
const BASE = ['--model', 'haiku', '--max-budget-usd', '0.25', '--setting-sources', 'user', '--strict-mcp-config'];
const HOLD_SECONDS = Number(process.env.HOLD_SECONDS ?? 900);
const HTTP_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop'];
const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Loads TypeScript modules of the app through vite's server-side loader, so the case uses the app's own code. */
async function withAppModules(paths, use) {
  const { createServer } = await import('vite');
  const vite = await createServer({ root: APP_ROOT, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    return await use(await Promise.all(paths.map((path) => vite.ssrLoadModule(path))));
  } finally {
    await vite.close();
  }
}

/** The child behaves as if a desktop app launched it: variables of an enclosing Claude session go; CLAUDE_CONFIG_DIR stays. */
function cleanEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_JOB_DIR|CLAUDE_PID|CLAUDE_AGENTS_.*|CLAUDE_EFFORT|AI_AGENT)$/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

/** A bearer value derived at run time, so no secret-shaped literal sits in the file. */
const bearer = (label) => createHash('sha256').update(`agide-hooks-check-${label}-${process.pid}`).digest('hex');

/** An HTTP listener on 127.0.0.1 that records every connection and request and answers `{}` (or `pong` on GET). */
function listener(name, replyTo = () => undefined) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = undefined;
      }
      seen.push({ kind: 'request', at: Date.now(), method: req.method, url: req.url, event: body?.hook_event_name, auth: req.headers.authorization === undefined ? 'none' : 'bearer' });
      const held = replyTo(body?.hook_event_name);
      res.on('close', () => {
        if (!res.writableFinished) seen.push({ kind: 'closed', at: Date.now(), event: body?.hook_event_name });
      });
      const send = () => {
        if (req.method === 'GET') res.writeHead(200, { 'content-type': 'text/plain' }).end(`${name}-pong`);
        else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(held?.body ?? {}));
      };
      if (held) setTimeout(send, held.delayMs);
      else send();
    });
  });
  server.on('connection', () => seen.push({ kind: 'connection' }));
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ port: server.address().port, seen, close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }) }),
    ),
  );
}

const sandbox = (allowedDomains) => ({
  enabled: true,
  autoAllowBashIfSandboxed: true,
  allowUnsandboxedCommands: false,
  network: { allowedDomains, deniedDomains: [], strictAllowlist: true },
});

const httpHooks = (port, token, timeouts = {}) =>
  Object.fromEntries(HTTP_EVENTS.map((event) => [event, [{ hooks: [{ type: 'http', url: `http://127.0.0.1:${port}/hooks/check`, headers: { Authorization: `Bearer ${token}` }, timeout: timeouts[event] ?? 30 }] }]]));

/** One curl per target, each line tagged; `rc` 0 with the listener's pong means the command reached it. */
function probeScript(targets, preamble = []) {
  const lines = ['#!/bin/sh', ...preamble, 'echo "proxy-env: ${HTTP_PROXY:+http_proxy_set} ${ALL_PROXY:+all_proxy_set} no_proxy=${NO_PROXY:-${no_proxy:-unset}}"'];
  // `--noproxy ''` makes curl use the sandbox proxy even for hosts that NO_PROXY lists; `--noproxy '*'` connects directly.
  for (const { tag, url, direct } of targets) {
    lines.push(`out=$(curl -s -m 5 --noproxy ${direct ? "'*'" : "''"} -w ' http=%{http_code}' ${url} 2>&1); echo "${tag} rc=$? out=$out"`);
  }
  return `${lines.join('\n')}\n`;
}

async function runClaude({ cwd, settingsPath, prompt, log }) {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-hook-events', ...BASE, '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio', '--settings', settingsPath];
  const child = spawn(CLAUDE, args, { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  const events = [];
  const prompts = [];
  let buffer = '';
  let stderr = '';
  const done = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  child.stderr.on('data', (data) => (stderr += data));
  child.stdout.on('data', (data) => {
    buffer += data;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      events.push(event);
      if (log) log.push(event);
      if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool') {
        prompts.push({ tool: event.request.tool_name, input: JSON.stringify(event.request.input).slice(0, 160) });
        child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { behavior: 'deny', message: 'the check denies every prompt' } } })}\n`);
      }
      if (event.type === 'result') child.stdin.end();
    }
  });
  child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`);
  const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
  await done;
  clearTimeout(timer);
  const result = events.find((event) => event.type === 'result');
  const toolResults = [];
  for (const event of events) for (const block of event.message?.content ?? []) if (block.type === 'tool_result') toolResults.push(typeof block.content === 'string' ? block.content : JSON.stringify(block.content));
  const hookResponses = events.filter((event) => event.type === 'system' && event.subtype === 'hook_response').map((event) => `${event.hook_event}:${event.outcome}${event.stderr ? ` ${String(event.stderr).slice(0, 120)}` : ''}`);
  return { cost: result?.total_cost_usd, subtype: result?.subtype, prompts, toolResults, hookResponses, stderr: stderr.slice(0, 300) };
}

const PROMPT = (script) => `Use the Bash tool once to run exactly this command: sh ${script}\nThen reply with the full output, verbatim, and nothing else.`;

async function check(name, build) {
  const dir = join(ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  const cwd = join(dir, 'cwd');
  mkdirSync(cwd, { recursive: true });
  const receiver = await listener('receiver', CASES[name].hold ?? (() => undefined));
  const probe = await listener('probe');
  const third = await listener('third');
  const token = bearer(name);
  const started = Date.now();
  const plan = build({ receiver: receiver.port, probe: probe.port, third: third.port, dir, cwd });
  const settingsPath = join(dir, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify(
      plan.appSettings
        ? await plan.appSettings({ url: `http://127.0.0.1:${receiver.port}/hooks/check`, token })
        : { hooks: { ...httpHooks(receiver.port, token, plan.entryTimeout), ...(plan.extraHooks ?? {}) }, ...(plan.sandbox ? { sandbox: plan.sandbox } : {}), ...(plan.permissions ? { permissions: plan.permissions(join(dir, 'probe.sh')) } : {}) },
    ),
  );
  chmodSync(settingsPath, 0o600);
  for (const [path, content] of Object.entries(plan.files ?? {})) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }
  const script = join(dir, 'probe.sh');
  writeFileSync(script, probeScript(plan.targets, plan.preamble));
  const run = plan.tui ? await runTui({ cwd, settingsPath, prompt: PROMPT(script), receiver: receiver.seen, waitMs: plan.waitMs ?? 120_000 }) : await runClaude({ cwd, settingsPath, prompt: PROMPT(script) });
  const outcome = {
    name,
    allowedDomains: plan.sandbox?.network.allowedDomains ?? (plan.appSettings ? JSON.parse(readFileSync(join(dir, 'settings-as-written.json'), 'utf8')).sandbox?.network?.allowedDomains : undefined),
    ...run,
    receiver: receiver.seen.filter((entry) => entry.kind !== 'connection').map((entry) => `${entry.kind === 'closed' ? 'closed:' : ''}${entry.event ? `hook:${entry.event}` : `${entry.method} ${entry.url}`} +${((entry.at - started) / 1000).toFixed(1)}s`),
    probe: probe.seen.map((entry) => (entry.kind === 'request' ? `${entry.method} ${entry.url}` : 'connection')),
    third: third.seen.map((entry) => (entry.kind === 'request' ? `${entry.method} ${entry.url}` : 'connection')),
    settingsFileAfterRun: existsSync(settingsPath) ? 'present' : 'removed',
    markers: plan.markers?.(),
  };
  await Promise.all([receiver.close(), probe.close(), third.close()]);
  rmSync(dir, { recursive: true, force: true });
  return outcome;
}

const targets = ({ receiver, probe, third }) => [
  { tag: 'receiver-proxy', url: `http://127.0.0.1:${receiver}/ping` },
  { tag: 'probe-proxy', url: `http://127.0.0.1:${probe}/via-proxy` },
  { tag: 'probe-direct', url: `http://127.0.0.1:${probe}/direct`, direct: true },
  { tag: 'probe-localhost-proxy', url: `http://localhost:${probe}/localhost-proxy` },
  { tag: 'probe-localhost-direct', url: `http://localhost:${probe}/localhost-direct`, direct: true },
  { tag: 'third-proxy', url: `http://127.0.0.1:${third}/third` },
];

const CASES = {
  port: (ports) => ({ sandbox: sandbox([`127.0.0.1:${ports.receiver}`]), targets: targets(ports) }),
  empty: (ports) => ({ sandbox: sandbox([]), targets: targets(ports) }),
  host: (ports) => ({ sandbox: sandbox(['127.0.0.1']), targets: targets(ports) }),
  merge: (ports) => {
    // The project hook shows that the project source loaded; the third listener, that its allow list holds beside the file's.
    const marker = join(ports.dir, 'project-loaded');
    return {
      sandbox: sandbox([`127.0.0.1:${ports.receiver}`]),
      files: {
        [join(ports.cwd, '.claude', 'settings.json')]: JSON.stringify({
          sandbox: { network: { allowedDomains: [`127.0.0.1:${ports.third}`] } },
          hooks: { Stop: [{ hooks: [{ type: 'command', command: `touch '${marker}'` }] }] },
        }),
      },
      targets: targets(ports),
      markers: () => ({ projectSourceLoaded: existsSync(marker) }),
    };
  },
  removal: (ports) => removal(ports, false),
  'removal-tui': (ports) => removal(ports, true),
  app: (ports) => appCase(ports),
  'hold-tui': () => ({ tui: true, waitMs: (HOLD_SECONDS + 180) * 1000, entryTimeout: { PermissionRequest: HOLD_SECONDS + 60 }, targets: [], preamble: ['echo held-and-allowed'] }),
};
// The receiver holds the PermissionRequest of `hold-tui` this long, then allows; the entry timeout is 60 seconds longer, as the app writes it.
CASES['hold-tui'].hold = (event) => (event === 'PermissionRequest' ? { delayMs: HOLD_SECONDS * 1000, body: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } } } : undefined);

/**
 * The settings of a session as `launchSettings` writes them for a profile with the Bash sandbox under the default hook
 * settings: a contribution that brings the sandbox and a PreToolUse command (the inspector's place; here a command
 * that notes it ran), the `http` entries of the grant and the loopback entry of the receiver's port.
 */
function appCase(ports) {
  const inboxDir = join(ports.dir, 'hook-inbox');
  const inspectorRan = join(ports.dir, 'pretooluse-command-ran');
  mkdirSync(inboxDir, { recursive: true });
  return {
    targets: [{ tag: 'receiver-proxy', url: `http://127.0.0.1:${ports.receiver}/ping` }],
    appSettings: (grant) =>
      withAppModules(['/src/core/session/launchArgs.ts', '/src/core/hooks/httpHookSettings.ts', '/src/core/hooks/hookSettings.ts'], ([launch, http, defaults]) => {
        const contribution = { sandbox: sandbox([]), hooks: { PreToolUse: [{ type: 'command', command: `cat > '${inspectorRan}'` }] } };
        const settings = launch.launchSettings({
          inboxDir,
          denyPaths: [],
          settings: contribution,
          httpHooks: http.httpHookEntries(grant, defaults.DEFAULT_HOOK_SETTINGS),
          loopbackEntry: http.loopbackEntry(grant.url),
        });
        writeFileSync(join(ports.dir, 'settings-as-written.json'), JSON.stringify({ ...settings, hooks: Object.keys(settings.hooks) }));
        return settings;
      }),
    markers: () => ({
      sessionStartFiles: existsSync(inboxDir) ? readdirSync(inboxDir).length : 0,
      preToolUseCommandRan: existsSync(inspectorRan),
    }),
  };
}

/** The `SessionStart` command hook removes the settings file and notes the time; the command waits, so later hooks come well after. */
function removal(ports, tui) {
  const marker = join(ports.dir, 'removed-at-start');
  return {
    tui,
    extraHooks: { SessionStart: [{ hooks: [{ type: 'command', command: `rm -f '${join(ports.dir, 'settings.json')}' && date +%s > '${marker}'` }] }] },
    permissions: (script) => ({ allow: [`Bash(sh ${script})`] }),
    preamble: ['sleep 8'],
    targets: [{ tag: 'wait', url: `http://127.0.0.1:${ports.receiver}/ping`, direct: true }],
    markers: () => ({ settingsRemovedAtStart: existsSync(marker) ? `${readFileSync(marker, 'utf8').trim()} (epoch seconds)` : false }),
  };
}

/** The interactive TUI in a PTY (node-pty of the app): passes the folder-trust dialog, types the prompt, waits for `Stop`, then exits. */
async function runTui({ cwd, settingsPath, prompt, receiver, waitMs }) {
  const pty = await import('node-pty');
  const args = [...BASE.filter((arg, index, all) => arg !== '--max-budget-usd' && all[index - 1] !== '--max-budget-usd'), '--permission-mode', 'manual', '--settings', settingsPath];
  const child = pty.spawn(CLAUDE, args, { name: 'xterm-256color', cols: 140, rows: 45, cwd, env: cleanEnv() });
  let screen = '';
  child.onData((data) => (screen += data));
  const plain = () => screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  const until = async (test, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (test()) return true;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  };
  const trust = await until(() => /trust/i.test(plain()) || receiver.length > 0, 30_000);
  if (trust && /trust/i.test(plain())) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const tail = plain().slice(-600);
    if (!/\u276f\s*1?\.?\s*Yes/.test(tail)) child.write('\x1b[B');
    await new Promise((resolve) => setTimeout(resolve, 500));
    child.write('\r');
  }
  await new Promise((resolve) => setTimeout(resolve, 4000));
  child.write(prompt.replace(/\n/g, ' '));
  await new Promise((resolve) => setTimeout(resolve, 500));
  child.write('\r');
  const stopped = await until(() => receiver.some((entry) => entry.event === 'Stop'), waitMs);
  child.write('/exit\r');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  child.kill();
  return { stopped, screenTail: plain().slice(-400) };
}

const wanted = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(CASES);
mkdirSync(ROOT, { recursive: true });
const report = {};
for (const name of wanted) {
  const build = CASES[name];
  if (!build) throw new Error(`unknown case ${name}`);
  // The merge case loads the project settings of its working directory; the others load the user settings only.
  if (name === 'merge') BASE.splice(BASE.indexOf('user'), 1, 'user,project');
  report[name] = await check(name, build);
  if (name === 'merge') BASE.splice(BASE.indexOf('user,project'), 1, 'user');
  console.log(JSON.stringify(report[name], null, 1));
}
writeFileSync(join(ROOT, 'report.json'), JSON.stringify(report, null, 2));
console.log(`report: ${join(ROOT, 'report.json')}`);
