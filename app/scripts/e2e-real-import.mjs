// Run with a signed-in, disposable Claude configuration directory below the system temporary directory.
// node scripts/e2e-real-import.mjs <configuration-directory>
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { cleanEnv, launchApp, passTrustDialog, timeline, waitFor } from './lib/realClaude.mjs';
import { DEFAULT_PROFILE_SETTINGS, seedDefaultProfile } from './lib/seedDefaultProfile.mjs';

const instruction = 'Supply a signed-in disposable configuration directory in the system temporary directory.';

function disposableFolder() {
  try {
    const temp = realpathSync(tmpdir());
    const config = realpathSync(process.argv[2]);
    const pathInTemp = relative(temp, config);
    if (pathInTemp && pathInTemp !== '..' && !pathInTemp.startsWith('..' + sep) && !isAbsolute(pathInTemp) && statSync(config).isDirectory()) {
      return { temp, config };
    }
  } catch { /* Report the same instruction for an unreadable folder. */ }
}

async function measure({ temp, config }) {
  const sourceId = randomUUID();
  const reference = 'sample-' + randomUUID().slice(0, 8);
  const log = timeline();
  const measurements = [];
  let run;
  let root;
  let stage = 'prepare';
  let ok = false;

  try {
    root = mkdtempSync(join(temp, 'agide-real-import-'));
    const cwd = join(root, 'work');
    const home = join(root, 'home');
    const appRoot = join(root, 'app');
    mkdirSync(cwd);
    mkdirSync(home);
    seedDefaultProfile(appRoot);
    writeFileSync(join(appRoot, 'profiles', 'default', 'settings.json'), JSON.stringify({
      ...DEFAULT_PROFILE_SETTINGS, claudeConfig: { mode: 'directory', path: config },
    }), { mode: 0o600 });

    stage = 'create the source conversation';
    execFileSync(process.env.AGIDE_CLAUDE_BIN || 'claude', [
      '-p', 'Remember the reference ' + reference + '. Reply with just OK.', '--model', 'haiku',
      '--session-id', sourceId, '--max-budget-usd', '0.25', '--tools', '',
    ], { cwd, env: cleanEnv({ HOME: home, CLAUDE_CONFIG_DIR: config }), timeout: 180_000, stdio: 'ignore' });
    log.mark('Source session finished');
    run = await launchApp({ cwd, env: { HOME: home, AGIDE_ROOT: appRoot, CLAUDE_CONFIG_DIR: config } });
    async function invoke(id, input) {
      const reply = await run.invoke(id, input);
      if (!reply.ok) throw new Error(id + ' failed');
      return reply.value;
    }
    const sources = await invoke('import_sources', {});
    const source = sources.sources.find(item => item.profileId === 'default');
    if (!source) throw new Error('The disposable configuration directory is missing.');
    const items = [{ sessionId: sourceId, sourceId: source.sourceId }];

    for (const mode of ['fork', 'in-place']) {
      stage = mode + ' preview';
      await waitFor(timeline(), stage, async () => {
        const preview = await invoke('import_preview', { items, targetProfileId: 'default' });
        return mode === 'fork' || !preview.warnings.some(w => w.kind === 'may_be_running');
      });
      stage = mode + ' import';
      const started = Date.now();
      const queued = await invoke('import_run', { items, mode, targetProfileId: 'default', newFolderTitle: 'Imported' });
      const job = await waitFor(timeline(), stage, async () => {
        const history = await invoke('import_log', {});
        const row = history.rows.find(item => item.importId === queued.importIds[0]);
        if (row?.state === 'failed' || row?.state === 'cancelled') throw new Error('The job did not import.');
        return row?.state === 'imported' && row;
      });
      const sessionId = job.resultSessionId;
      if (!sessionId || (sessionId === sourceId) !== (mode === 'in-place')) throw new Error('Unexpected adopted session ID.');
      const adopted = await invoke('session_get', { sessionId });
      if (adopted.status !== 'exited') throw new Error('The adopted session must start exited.');
      const importedMs = Date.now() - started;
      stage = mode + ' resume';
      await invoke('session_resume', { sessionId });
      const scoped = { ...run, seen: async () => (await run.seen()).filter(event => event.sessionId === sessionId) };
      await passTrustDialog(scoped, timeline(), sessionId);
      await waitFor(timeline(), 'session ready', async () => (await invoke('session_get', { sessionId })).status === 'idle');
      await invoke('session_send_text', { sessionId, text: 'What reference did I ask you to remember? Reply with the reference alone.' });
      await waitFor(timeline(), 'reply with the original reference', async () => (await scoped.seen()).some(event =>
        event.type === 'session.hook' && event.hookEvent === 'Stop' && event.payload.last_assistant_message?.includes(reference)));
      measurements.push({ mode, importedMs, resumeAndRecallMs: Date.now() - started - importedMs, recoveredHistory: true });
      log.mark(mode + ' recalled the source conversation');
      await invoke('session_close', { sessionId });
    }
    ok = true;
  } catch {
    if (stage === 'prepare') { console.error(instruction); return false; }
    log.mark('Failed to ' + stage);
  } finally {
    try { await run?.app.close(); }
    finally {
      try { if (run) rmSync(run.userData, { recursive: true, force: true }); }
      finally { if (root) rmSync(root, { recursive: true, force: true }); }
    }
  }
  console.log(JSON.stringify({ ok, measurements, timeline: log.entries }, null, 2));
  return ok;
}

const folder = disposableFolder();
if (!folder) {
  console.error(instruction);
  process.exitCode = 1;
} else {
  try { process.exitCode = await measure(folder) ? 0 : 1; }
  catch {
    console.error(instruction);
    process.exitCode = 1;
  }
}
