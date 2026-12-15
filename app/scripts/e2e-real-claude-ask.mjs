// Real-Claude check of inbox_ask (0043 sections 4.4 and 6): launches the built app hidden with the real CLI and checks
// that the answer to a question reaches the asking session on every path the app uses.
//   pty-call     a PTY session asks with options and waits; the script answers through inbox_answer while the call is
//                open; the session replies with the option id (delivery in_call)
//   pty-later    the same session asks with wait false and ends its turn; the script answers; the app types the fixed
//                notice into the idle terminal and the agent reads the answer with inbox_ask_result (notice, then read)
//   approval     another PTY session, launched in the mode default so that each Bash command asks and with an
//                approval wait of a minute, runs a command for each case: the script allows the first held
//                PermissionRequest from the card, denies the next with a message the agent repeats, and leaves the
//                last to the wait, after which the terminal dialog decides: the reminder item appears, the script
//                answers the dialog with Enter and the reminder closes. Then a Shift+Tab in the terminal moves the session to acceptEdits: the report shows on the bus,
//                is not stored, and session_set_mode keeps it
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
const DENY_MESSAGE = 'Use the release script instead';
const PROMPT_DENY = 'Run this Bash command and nothing else: echo denied > denied.txt. If it is denied, reply with just the message you were given, word for word.';
const PROMPT_EXPIRY = 'Run this Bash command and nothing else: echo expired > expired.txt. Then reply with just: done';
const PROMPT_MODE = 'Reply with just: ok';
const TURN_MS = 420_000;
const AGENT_PROMPT = `Call ${TOOL} with exactly this input: ${JSON.stringify({ question: 'Which shape?', options: [{ id: 'round', label: 'Round' }, { id: 'square', label: 'Square' }] })}. Wait for its result, then reply with just the option id it returned. Use no other tool.`;
const AGENT_LATER_PROMPT = `Call ${TOOL} with exactly this input: ${JSON.stringify({ question: 'Which edge?', options: [{ id: 'sharp', label: 'Sharp' }, { id: 'soft', label: 'Soft' }], wait: false })}. Then run the Bash command sleep 25 and reply with just: asked. When you are told later that the answer is ready, read it with the tool inbox_ask_result of the same server and reply with just the option id.`;

const log = timeline();
const result = { ok: false, cases: {}, launchArgs: LAUNCH_ARGS, timeline: log.entries };
const cwd = sessionCwd();
const taskBase = mkdtempSync(join(tmpdir(), 'agide-real-ask-base-'));
// Removes it also when the script fails before the try block.
process.once('exit', () => rmSync(taskBase, { recursive: true, force: true }));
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

  if (runs('pty-call') || runs('pty-later')) {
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
    if (sessionId !== undefined) {
      await invoke('session_close', { sessionId });
      sessionId = undefined;
    }
    // The wait of the approvals is the one the session launches with (the CLI's entry timeout is written from it), so
    // it is set before the launch; the card answers of the allow and deny turns come within seconds.
    const waited = await invoke('hooks_settings_set', { approvalWaitMinutes: 1 });
    if (!waited.ok) throw new Error(`hooks_settings_set: ${JSON.stringify(waited)}`);
    // The profile's default mode is auto, whose classifier allows a plain echo; under default every Bash command asks.
    const created = await invoke('session_create', { folderId: folder.value.id, cwd, title: 'Approvals', permissionMode: 'default' });
    if (!created.ok) throw new Error(`approval session: ${JSON.stringify(created)}`);
    sessionId = created.value.sessionId;
    await invoke('ui_focus_node', { nodeId: created.value.leafId });
    await run.page.getByTestId('terminal-pane').waitFor();
    const steps = timeline();
    const c = (result.cases.approval = { timeline: steps.entries });
    // Each turn gets a limit of its own: a Haiku turn with a permission dialog took minutes in some runs.
    const turnLimit = () => {
      const started = Date.now();
      return { ...steps, expired: () => Date.now() - started > TURN_MS };
    };
    c.trustDialogShown = await passTrustDialog(run, steps, sessionId);
    const items = async (origin) => ((await invoke('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] })).value?.items ?? []).filter((item) => item.origin === origin && item.sessionId === sessionId);
    const heldItem = async (seen) => (await items('hook:PermissionRequest')).find((item) => !seen.has(item.id) && item.state !== 'done' && item.payload?.hold !== undefined);
    const prompts = async () => (await run.seen()).filter((event) => event.type === 'session.hook' && event.hookEvent === 'UserPromptSubmit' && event.sessionId === sessionId).length;
    const turn = async (prompt, what, onTick) => {
      const before = (await stops()).length;
      const submitted = await prompts();
      await invoke('session_send_text', { sessionId, text: prompt });
      steps.mark(`${what}: prompt sent`);
      let sent = Date.now();
      return waitFor(turnLimit(), `${what} Stop`, async () => {
        // A prompt typed while the CLI still starts can stay in its input box: Enter submits it.
        if (Date.now() - sent > 20_000 && (await prompts()) === submitted) {
          await invoke('session_write', { sessionId, data: '\r' });
          steps.mark(`${what}: Enter for a prompt that was not submitted`);
          sent = Date.now();
        }
        await onTick?.();
        return (await stops())[before];
      });
    };
    const seen = new Set();
    const answerHeld = (what, decision) => async () => {
      if (c[what] !== undefined) return;
      const item = await heldItem(seen);
      if (item === undefined) return;
      seen.add(item.id);
      const reply = await invoke('hook_approval_answer', { itemId: item.id, ...decision });
      c[what] = { itemId: item.id, answer: reply.ok ? reply.value.state : reply.error.code, classLabel: item.payload.classId ?? item.payload.gate?.classId };
      steps.mark(`${what}: hook_approval_answer ${c[what].answer}`);
    };

    const allowed = await turn(PROMPT_APPROVAL, 'allow', answerHeld('allow', { behavior: 'allow' }));
    c.allow.fileWritten = readdirSync(cwd).includes('approval.txt');
    c.allow.reply = allowed.payload?.last_assistant_message;

    const denied = await turn(PROMPT_DENY, 'deny', answerHeld('deny', { behavior: 'deny', message: DENY_MESSAGE }));
    c.deny.fileWritten = readdirSync(cwd).includes('denied.txt');
    c.deny.reply = denied.payload?.last_assistant_message;

    let reminder;
    let entered = false;
    const expired = await turn(PROMPT_EXPIRY, 'expiry', async () => {
      reminder ??= (await items('hooks:terminal_dialog'))[0];
      if (reminder === undefined || entered) return;
      steps.mark('expiry: the reminder is posted');
      await waitFor(turnLimit(), 'the terminal dialog', async () => /Doyouwantto|proceed/i.test(await run.screenTail(1500)));
      await run.page.getByTestId('terminal-host').first().click();
      await run.page.keyboard.press('Enter');
      entered = true;
      steps.mark('expiry: the dialog answered with Enter in the terminal');
    });
    const expiredItem = (await items('hook:PermissionRequest')).find((item) => item.payload?.toolInput?.command?.includes('expired.txt'));
    const after = reminder === undefined ? undefined : (await items('hooks:terminal_dialog')).find((item) => item.id === reminder.id);
    c.expiry = {
      approvalResolution: expiredItem?.resolution,
      reminder: reminder && { message: reminder.message, details: reminder.details, urgency: reminder.urgency, kind: reminder.kind, textAuthor: reminder.textAuthor, payload: reminder.payload },
      reminderAfter: after && { state: after.state, resolution: after.resolution },
      fileWritten: readdirSync(cwd).includes('expired.txt'),
      reply: expired.payload?.last_assistant_message,
    };
    await invoke('hooks_settings_set', { approvalWaitMinutes: 15 });

    await invoke('session_write', { sessionId, data: '\x1b[Z' });
    steps.mark('mode: Shift+Tab in the terminal');
    await turn(PROMPT_MODE, 'mode');
    const reports = (await run.seen()).filter((event) => event.type === 'session.mode_reported' && event.sessionId === sessionId).map((event) => `${event.reported.mode}/${event.launchMode}`);
    const storedAfterReport = (await invoke('session_get', { sessionId })).value?.permissionMode;
    const kept = await invoke('session_set_mode', { sessionId, mode: 'acceptEdits' });
    c.mode = { reports, storedAfterReport, keptByUser: kept.ok ? kept.value.permissionMode : kept.error.code };

    c.ok =
      c.allow.answer === 'answered' &&
      c.allow.fileWritten &&
      c.deny.answer === 'answered' &&
      !c.deny.fileWritten &&
      (c.deny.reply ?? '').toLowerCase().includes('release script') &&
      c.expiry.approvalResolution === 'expired' &&
      c.expiry.reminder?.urgency === 'high' &&
      c.expiry.reminder?.textAuthor === 'app' &&
      c.expiry.reminder?.message === 'Approvals: a permission dialog waits in its terminal' &&
      c.expiry.reminder?.payload?.focusLink === true &&
      c.expiry.reminderAfter?.state === 'done' &&
      c.expiry.fileWritten &&
      reports.includes('default/default') &&
      reports.includes('acceptEdits/default') &&
      storedAfterReport === 'default' &&
      c.mode.keptByUser === 'acceptEdits';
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
