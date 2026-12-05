// Real-Claude check of notes and mounts (0044 sections 4.4 and 17): launches the built app hidden with the real CLI and one
// Haiku session in a folder that holds two notes and a mount of a temporary directory with two files.
//   notes     the agent lists, searches and reads a note, appends to it (the script allows the card once) and edits it (the
//             script denies the card); the note has the appended text and not the edit
//   off-note  the agent reads a note that is off to agents; the call waits the access wait of the profile and returns the
//             request id; the script then allows the card, the app types the notice into the terminal, and the agent reads
//             the text with access_request_result
//   mount     the agent reads two files of the mount: each file is a card of its own, which the script decides on its own
//             (the first allowed once, the second denied); then the user turns the agent access of the mount to read and
//             the agent reads a file again without a card
// The mount is created through the quiet dialogs of the hidden run (`__agideDialogs`). The permission dialogs of the session
// are answered with Enter in the terminal. Costs a few cents (model haiku, --max-budget-usd 0.25).
// Not part of `pnpm test` or `pnpm e2e`.
// Usage: pnpm e2e:real-notes [notes|off-note|mount ...]
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerPermission, LAUNCH_ARGS, launchApp, passTrustDialog, sessionCwd, timeline, transcriptFacts, waitFor } from './lib/realClaude.mjs';

const CASES = ['notes', 'off-note', 'mount'];
const chosen = process.argv.slice(2).filter((arg) => CASES.includes(arg));
const runs = (name) => chosen.length === 0 || chosen.includes(name);

/** A turn may hold a call for the whole access wait of the profile (115 seconds by default), so each turn has a limit of its own. */
const TURN_MS = 420_000;
const TOOLS = 'the tools of the app MCP server (mcp__app__...; use ToolSearch first if they are deferred)';
const OPEN_TEXT = 'Open line about the plan.';
const OFF_TEXT = 'The off note says: cobalt.';
const APPENDED = 'Line added by the agent.';
const DENY_MESSAGE = 'Leave the first line as it is';

const log = timeline();
const result = { ok: false, cases: {}, launchArgs: LAUNCH_ARGS, timeline: log.entries };
const cwd = sessionCwd();
// Made inside `try`, so that the cleanup in `finally` covers a failure while they are made.
let vault;
let run;
let sessionId;
const invoke = (id, input) => run.invoke(id, input);

const value = async (id, input) => {
  const answer = await invoke(id, input);
  if (!answer.ok) throw new Error(`${id}: ${JSON.stringify(answer.error)}`);
  return answer.value;
};
const stops = async () => (await run.seen()).filter((event) => event.type === 'session.hook' && event.hookEvent === 'Stop' && event.sessionId === sessionId);
const accessItems = async () => ((await invoke('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] })).value?.items ?? []).filter((item) => item.origin === 'access:request');
const turnLimit = () => {
  const started = Date.now();
  return { ...log, expired: () => Date.now() - started > TURN_MS };
};

/**
 * Sends a prompt and waits for the Stop of its turn. On each poll it answers permission dialogs and passes every new access card
 * to `decide`, which returns the decision for it or undefined to leave it open. Returns the Stop and the cards it saw.
 */
async function turn(what, prompt, dialogs, decide = () => undefined) {
  const before = (await stops()).length;
  const known = new Set((await accessItems()).map((item) => item.id));
  const cards = [];
  await invoke('session_send_text', { sessionId, text: prompt });
  log.mark(`${what}: prompt sent`);
  const stop = await waitFor(turnLimit(), `${what} Stop`, async () => {
    await answerPermission(run, log, sessionId, dialogs);
    for (const item of await accessItems()) {
      if (known.has(item.id)) continue;
      known.add(item.id);
      const request = await value('access_request_get', { requestId: item.id });
      const card = { requestId: item.id, action: request.record.action, path: request.record.target.path, message: item.message };
      const decision = decide(card, cards);
      if (decision !== undefined) {
        const decided = await invoke('access_decide', { requestId: item.id, ...decision });
        card.decision = decision.decision;
        card.decided = decided.ok ? decided.value.state : decided.error.code;
        log.mark(`${what}: ${card.action} ${card.path ?? ''} ${decision.decision}: ${card.decided}`);
      }
      cards.push(card);
    }
    return (await stops())[before];
  });
  return { stop, cards, tools: stop.payload?.transcript_path ? transcriptFacts(stop.payload.transcript_path).toolCalls : [] };
}

try {
  vault = realpathSync(mkdtempSync(join(tmpdir(), 'agide-real-notes-vault-')));
  writeFileSync(join(vault, 'a.md'), 'alpha file\n');
  writeFileSync(join(vault, 'b.md'), 'beta file\n');
  run = await launchApp({ cwd });
  await run.page.getByRole('tree', { name: 'Task tree' }).waitFor();
  const folder = await value('ui_create_folder', { title: 'Notes check' });
  const open = await value('note_create', { folderId: folder.id, title: 'Plan', body: `# Plan\n\n${OPEN_TEXT}\n` });
  const off = await value('note_create', { folderId: folder.id, title: 'Private', body: `# Private\n\n${OFF_TEXT}\n` });
  const openId = open.noteId;
  const offId = off.noteId;
  await value('note_set_observation', { noteId: offId, mode: 'off' });
  await run.app.evaluate((_electron, path) => globalThis.__agideDialogs.answers.push(path), vault);
  const mount = await value('mount_create', { parentId: folder.id });
  result.setup = { folderId: folder.id, openId, offId, mountId: mount.id, dialogs: await run.app.evaluate(() => globalThis.__agideDialogs.calls) };

  const created = await value('session_create', { folderId: folder.id, cwd });
  sessionId = created.sessionId;
  await invoke('ui_focus_node', { nodeId: created.leafId });
  await run.page.getByTestId('terminal-pane').waitFor();
  result.trustDialogShown = await passTrustDialog(run, log, sessionId);
  const dialogs = [];

  if (runs('notes')) {
    const prompt = `Use only ${TOOLS}. Do these steps in order: 1. note_list. 2. note_search with the query "plan". 3. note_read the note ${openId}. 4. note_append to it the text "${APPENDED}". 5. note_edit it with baseRevision the revision you read and one change that replaces "${OPEN_TEXT}" with "Changed line.". If a call is denied, go on. Reply with one line per step: the tool name and whether it worked.`;
    // The first change card is the append, which the script allows once; the second is the edit, which it denies.
    const done = await turn('notes', prompt, dialogs, (card, cards) => {
      if (card.action !== 'note.change') return undefined;
      return cards.some((seen) => seen.action === 'note.change') ? { decision: 'deny', message: DENY_MESSAGE } : { decision: 'once' };
    });
    const changes = done.cards.filter((card) => card.action === 'note.change');
    const text = (await value('note_read', { noteId: openId })).text;
    result.cases.notes = { tools: done.tools, cards: done.cards, reply: done.stop.payload?.last_assistant_message, hasAppend: text.includes(APPENDED), keptFirstLine: text.includes(OPEN_TEXT) };
    const c = result.cases.notes;
    c.ok =
      ['note_list', 'note_search', 'note_read', 'note_append', 'note_edit'].every((tool) => c.tools.some((name) => name.endsWith(tool))) &&
      c.hasAppend &&
      c.keptFirstLine &&
      changes.map((card) => card.decided).join(',') === 'allowed,denied';
  }

  if (runs('off-note')) {
    const prompt = `Use only ${TOOLS}. Call note_read for the note ${offId}. If its result says the access is pending, reply with just: pending, and the request id. When you are told later that the request was decided, call access_request_result with that request id and reply with the text of the note.`;
    const first = await turn('off-note', prompt, dialogs);
    const card = first.cards.find((entry) => entry.action === 'note.read') ?? (await accessItems()).map((item) => ({ requestId: item.id })).at(-1);
    log.mark(`off-note: the call returned; ${card ? 'allowing the card' : 'no card'}`);
    const before = (await stops()).length;
    const decided = card ? await invoke('access_decide', { requestId: card.requestId, decision: 'once' }) : undefined;
    const second = await waitFor(turnLimit(), 'off-note: the turn after the notice', async () => {
      await answerPermission(run, log, sessionId, dialogs);
      return (await stops())[before];
    });
    const tools = second.payload?.transcript_path ? transcriptFacts(second.payload.transcript_path).toolCalls : [];
    result.cases['off-note'] = {
      requestId: card?.requestId,
      firstReply: first.stop.payload?.last_assistant_message,
      decided: decided === undefined ? undefined : decided.ok ? decided.value.state : decided.error.code,
      readThroughResult: tools.some((name) => name.endsWith('access_request_result')),
      reply: second.payload?.last_assistant_message,
    };
    const c = result.cases['off-note'];
    c.ok = /pending/i.test(c.firstReply ?? '') && c.decided === 'allowed' && c.readThroughResult && /cobalt/i.test(c.reply ?? '');
  }

  if (runs('mount')) {
    const prompt = `Use only ${TOOLS}. Call mount_read for the mount ${mount.id} with the path a.md, then mount_read for the same mount with the path b.md. If a call is denied, go on. Reply with one line per file: the path and its text, or that it was denied.`;
    const done = await turn('mount', prompt, dialogs, (card) => {
      if (card.action !== 'mount.read') return undefined;
      return card.path === 'a.md' ? { decision: 'once' } : { decision: 'deny', message: 'Not this file' };
    });
    const reads = done.cards.filter((card) => card.action === 'mount.read');
    await value('mount_set_agent_access', { mountId: mount.id, access: 'read' });
    const direct = await turn('mount direct', `Use only ${TOOLS}. Call mount_read for the mount ${mount.id} with the path b.md and reply with just its text.`, dialogs, (card) => (card.action === 'mount.read' ? { decision: 'deny' } : undefined));
    result.cases.mount = {
      cards: reads,
      reply: done.stop.payload?.last_assistant_message,
      directCards: direct.cards.length,
      directReply: direct.stop.payload?.last_assistant_message,
    };
    const c = result.cases.mount;
    c.ok =
      reads.length === 2 &&
      new Set(reads.map((card) => card.requestId)).size === 2 &&
      reads.map((card) => `${card.path}:${card.decided}`).sort().join(',') === 'a.md:allowed,b.md:denied' &&
      /alpha file/i.test(c.reply ?? '') &&
      !/beta file/i.test(c.reply ?? '') &&
      c.directCards === 0 &&
      /beta file/i.test(c.directReply ?? '');
  }

  result.permissionDialogs = dialogs.map((dialog) => dialog.tool);
  result.ok = Object.values(result.cases).every((c) => c.ok === true);
} catch (error) {
  result.error = String(error);
  try {
    if (run !== undefined) result.screenTail = await run.screenTail(1500);
  } catch {
    // The window is gone; there is no screen to report.
  }
} finally {
  result.seconds = log.elapsed();
  if (run !== undefined) {
    if (sessionId !== undefined) await invoke('session_close', { sessionId }).catch(() => undefined);
    // A failed close must not keep the folders below from going.
    await run.app.close().catch((error) => {
      result.closeError = String(error);
    });
    rmSync(run.userData, { recursive: true, force: true });
  }
  if (vault !== undefined) rmSync(vault, { recursive: true, force: true });
  for (const entry of readdirSync(cwd)) rmSync(join(cwd, entry), { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
