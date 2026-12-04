// Real-Claude check of inbox_ask (0043 sections 4.4 and 6): launches the built app hidden with the real CLI and checks
// that the answer to a question reaches the asking session on every path the app uses.
//   pty-call     a PTY session asks with options and waits; the script answers through inbox_answer while the call is
//                open; the session replies with the option id (delivery in_call)
//   pty-later    the same session asks with wait false and ends its turn; the script answers; the app types the fixed
//                notice into the idle terminal and the agent reads the answer with inbox_ask_result (notice, then read)
//   approval     the same session runs a Bash command that needs a permission; the script allows the held
//                PermissionRequest from the card through hook_approval_answer (skipped while that command is not built)
//   stream-call  a one-agent Haiku swarm (a stream-json session) asks with options and waits; the script answers in
//                the call; the agent's reply carries the option id
//   stream-later a one-agent Haiku swarm asks with wait false and then runs a short sleep; the script answers during
//                the sleep (queued), the app writes the fixed notice to the agent's stdin when the turn's result comes
//                (stdin), and the agent reads the answer with inbox_ask_result (read). The swarm ends an agent at a
//                result that leaves it no queued message, so this case also shows that the notice reaches the agent
//                before that
// The permission dialogs of the PTY session are answered with Enter in the terminal; the swarm's tool approvals are
// allowed through swarm_approval_answer. The loopback and hold checks of the hook transport are in
// e2e-real-claude-hooks.mjs. One Claude process runs at a time: the PTY session closes before a swarm starts, and each
// swarm ends before the next one starts.
// Costs a few cents (model haiku, --max-budget-usd 0.25 per process). Not part of `pnpm test` or `pnpm e2e`.
// Usage: pnpm build && node scripts/e2e-real-claude-ask.mjs [pty-call|pty-later|approval|stream-call|stream-later ...]
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerPermission, LAUNCH_ARGS, launchApp, passTrustDialog, sessionCwd, timeline, transcriptFacts, waitFor } from './lib/realClaude.mjs';
import { haikuSwarm, waitForSwarmEnd } from './lib/realSwarm.mjs';

const CASES = ['pty-call', 'pty-later', 'approval', 'stream-call', 'stream-later'];
const chosen = process.argv.slice(2).filter((arg) => CASES.includes(arg));
const runs = (name) => chosen.length === 0 || chosen.includes(name);

const TOOL = 'the app MCP server tool inbox_ask (mcp__app__inbox_ask; use ToolSearch first if it is deferred)';
const PROMPT_CALL = `Call ${TOOL} with exactly this input: ${JSON.stringify({ question: 'Which colour should the button be?', options: [{ id: 'red', label: 'Red' }, { id: 'teal', label: 'Teal' }] })}. Wait for its result, then reply with just the option id it returned.`;
const PROMPT_LATER = `Call ${TOOL} with exactly this input: ${JSON.stringify({ question: 'Which size should the button be?', options: [{ id: 'small', label: 'Small' }, { id: 'large', label: 'Large' }], wait: false })}. Then reply with just: asked. When you are told later that the answer is ready, read it with inbox_ask_result and reply with just the option id.`;
const APPROVAL_MARK = 'approved-from-card';
const PROMPT_APPROVAL = `Run this Bash command and nothing else: echo ${APPROVAL_MARK} > approval.txt. Then reply with just: done`;
const AGENT_PROMPT = `Call ${TOOL} with exactly this input: ${JSON.stringify({ question: 'Which shape?', options: [{ id: 'round', label: 'Round' }, { id: 'square', label: 'Square' }] })}. Wait for its result, then reply with just the option id it returned. Use no other tool.`;
const AGENT_LATER_PROMPT = `Call ${TOOL} with exactly this input: ${JSON.stringify({ question: 'Which edge?', options: [{ id: 'sharp', label: 'Sharp' }, { id: 'soft', label: 'Soft' }], wait: false })}. Then run the Bash command sleep 25 and reply with just: asked. When you are told later that the answer is ready, read it with the tool inbox_ask_result of the same server and reply with just the option id.`;

const log = timeline();
const result = { ok: false, cases: {}, launchArgs: LAUNCH_ARGS, timeline: log.entries };
const cwd = sessionCwd();
const taskBase = mkdtempSync(join(tmpdir(), 'agide-real-ask-base-'));
const run = await launchApp({ cwd, env: { AGIDE_TASK_BASE: taskBase } });
const { invoke } = run;
let sessionId;

const askChanges = async (askId) =>
  (await run.seen()).filter((event) => event.type === 'inbox.ask_changed' && event.askId === askId).map((event) => `${event.callState}/${event.delivery}`);
const stops = async () => (await run.seen()).filter((event) => event.type === 'session.hook' && event.hookEvent === 'Stop' && event.sessionId === sessionId);
const askItems = async () => ((await invoke('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] })).value?.items ?? []).filter((item) => item.origin === 'mcp:inbox_ask');

/** Waits for the next Stop of the PTY session after `after` Stops, answering permission dialogs on the way; `onTick` runs on each poll. */
async function nextStop(after, dialogs, onTick = async () => undefined) {
  return waitFor(log, `Stop number ${after + 1}`, async () => {
    await answerPermission(run, log, sessionId, dialogs);
    await onTick();
    return (await stops())[after];
  });
}

/** Answers the first open ask item of the session that is not in `seen`, with the given choice. */
async function answerAsk(seen, choice) {
  const item = (await askItems()).find((candidate) => !seen.has(candidate.id) && candidate.state !== 'done');
  if (item === undefined) return undefined;
  seen.add(item.id);
  const answered = await invoke('inbox_answer', { itemId: item.id, choice });
  log.mark(`answered ${item.id} with ${choice}: ${answered.ok ? answered.value.delivery : answered.error.code}`);
  return item.id;
}

try {
  await run.page.getByRole('tree', { name: 'Task tree' }).waitFor();
  const folder = await invoke('ui_create_folder', { title: 'Ask check' });
  if (!folder.ok) throw new Error(`folder: ${JSON.stringify(folder)}`);
  const dialogs = [];
  const answered = new Set();

  if (runs('pty-call') || runs('pty-later') || runs('approval')) {
    const created = await invoke('session_create', { folderId: folder.value.id, cwd });
    if (!created.ok) throw new Error(`session: ${JSON.stringify(created)}`);
    sessionId = created.value.sessionId;
    await invoke('ui_focus_node', { nodeId: created.value.leafId });
    await run.page.getByTestId('terminal-pane').waitFor();
    result.trustDialogShown = await passTrustDialog(run, log, sessionId);
  }

  if (runs('pty-call')) {
    const before = (await stops()).length;
    await invoke('session_send_text', { sessionId, text: PROMPT_CALL });
    log.mark('pty-call: prompt sent');
    let askId;
    const stop = await nextStop(before, dialogs, async () => {
      askId ??= await answerAsk(answered, 'teal');
    });
    result.cases['pty-call'] = {
      askId,
      deliveries: askId === undefined ? [] : await askChanges(askId),
      reply: stop.payload?.last_assistant_message,
    };
    const c = result.cases['pty-call'];
    c.ok = c.deliveries.includes('returned/in_call') && /teal/i.test(c.reply ?? '');
  }

  if (runs('pty-later')) {
    const before = (await stops()).length;
    await invoke('session_send_text', { sessionId, text: PROMPT_LATER });
    log.mark('pty-later: prompt sent');
    await nextStop(before, dialogs);
    log.mark('pty-later: the turn that asked ended');
    const askId = await answerAsk(answered, 'large');
    const stop = await nextStop(before + 1, dialogs);
    const deliveries = askId === undefined ? [] : await askChanges(askId);
    const tools = stop.payload?.transcript_path ? transcriptFacts(stop.payload.transcript_path).toolCalls : [];
    result.cases['pty-later'] = { askId, deliveries, reply: stop.payload?.last_assistant_message, readThroughTool: tools.some((name) => /inbox_ask_result/.test(name)) };
    const c = result.cases['pty-later'];
    c.ok = deliveries.includes('returned/notice') && deliveries.includes('returned/read') && c.readThroughTool && /large/i.test(c.reply ?? '');
  }

  if (runs('approval')) {
    const before = (await stops()).length;
    await invoke('session_send_text', { sessionId, text: PROMPT_APPROVAL });
    log.mark('approval: prompt sent');
    let answer;
    const stop = await waitFor(log, 'the approval Stop', async () => {
      if (answer === undefined) {
        const item = ((await invoke('inbox_list', { kinds: ['approval'] })).value?.items ?? []).find((candidate) => candidate.origin === 'hook:PermissionRequest' && candidate.sessionId === sessionId);
        if (item !== undefined) {
          const reply = await invoke('hook_approval_answer', { itemId: item.id, behavior: 'allow' });
          answer = reply.ok ? 'allowed from the card' : reply.error.code;
          log.mark(`approval: hook_approval_answer ${answer}`);
          if (!reply.ok) await answerPermission(run, log, sessionId, dialogs);
        }
      } else if (answer !== 'allowed from the card') {
        await answerPermission(run, log, sessionId, dialogs);
      }
      return (await stops())[before];
    });
    result.cases.approval = { answer, reply: stop.payload?.last_assistant_message, fileWritten: readdirSync(cwd).includes('approval.txt') };
    const c = result.cases.approval;
    c.ok = c.answer === 'not_built' ? 'skipped: hook_approval_answer is not built' : c.answer === 'allowed from the card' && c.fileWritten;
  }

  if (sessionId !== undefined) {
    await invoke('session_close', { sessionId });
    sessionId = undefined;
  }

  if (runs('stream-call')) {
    const started = await invoke('swarm_start', { definition: haikuSwarm('Ask from a stream-json agent', [{ name: 'asker', prompt: AGENT_PROMPT }]) });
    if (!started.ok) throw new Error(`swarm: ${JSON.stringify(started)}`);
    const { swarmId } = started.value;
    log.mark(`stream-call: swarm ${swarmId} started`);
    const approvals = new Set();
    let askId;
    const status = await waitForSwarmEnd(run, log, swarmId, async () => {
      for (const item of (await invoke('inbox_list', { kinds: ['approval'] })).value?.items ?? []) {
        if (item.origin !== 'swarm:can_use_tool' || approvals.has(item.id)) continue;
        approvals.add(item.id);
        const { agent, requestId } = item.payload;
        await invoke('swarm_approval_answer', { swarmId, agent, requestId, decision: 'allow' });
        log.mark(`stream-call: allowed ${item.payload.request?.tool_name}`);
      }
      askId ??= await answerAsk(answered, 'square');
    });
    const results = (await invoke('swarm_results', { swarmId })).value;
    const reply = JSON.stringify(results ?? {});
    result.cases['stream-call'] = { askId, state: status.state, deliveries: askId === undefined ? [] : await askChanges(askId), toolApprovals: approvals.size, replyHasChoice: /square/i.test(reply) };
    const c = result.cases['stream-call'];
    c.ok = c.deliveries.includes('returned/in_call') && c.replyHasChoice;
  }

  if (runs('stream-later')) {
    const started = await invoke('swarm_start', { definition: haikuSwarm('Ask later from a stream-json agent', [{ name: 'later', prompt: AGENT_LATER_PROMPT }]) });
    if (!started.ok) throw new Error(`swarm: ${JSON.stringify(started)}`);
    const { swarmId } = started.value;
    log.mark(`stream-later: swarm ${swarmId} started`);
    const approvals = new Set();
    let askId;
    const status = await waitForSwarmEnd(run, log, swarmId, async () => {
      for (const item of (await invoke('inbox_list', { kinds: ['approval'] })).value?.items ?? []) {
        if (item.origin !== 'swarm:can_use_tool' || approvals.has(item.id)) continue;
        approvals.add(item.id);
        const { agent, requestId } = item.payload;
        await invoke('swarm_approval_answer', { swarmId, agent, requestId, decision: 'allow' });
        log.mark(`stream-later: allowed ${item.payload.request?.tool_name}`);
      }
      askId ??= await answerAsk(answered, 'soft');
    });
    const results = (await invoke('swarm_results', { swarmId })).value;
    const deliveries = askId === undefined ? [] : await askChanges(askId);
    result.cases['stream-later'] = { askId, state: status.state, deliveries, toolApprovals: approvals.size, replyHasChoice: /soft/i.test(JSON.stringify(results ?? {})) };
    const c = result.cases['stream-later'];
    c.ok = deliveries.includes('returned/stdin') && deliveries.includes('returned/read') && c.replyHasChoice;
  }

  result.permissionDialogs = dialogs.map((dialog) => dialog.tool);
  result.ok = Object.values(result.cases).every((c) => c.ok === true || (typeof c.ok === 'string' && c.ok.startsWith('skipped')));
} catch (error) {
  result.error = String(error);
  try {
    result.screenTail = await run.screenTail(1500);
  } catch {
    // The window is gone; there is no screen to report.
  }
} finally {
  result.seconds = log.elapsed();
  if (sessionId !== undefined) await invoke('session_close', { sessionId }).catch(() => undefined);
  await run.app.close();
  rmSync(run.userData, { recursive: true, force: true });
  rmSync(taskBase, { recursive: true, force: true });
  for (const entry of readdirSync(cwd)) rmSync(join(cwd, entry), { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
