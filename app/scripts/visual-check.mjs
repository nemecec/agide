// Walks the app's states in a window of fixed size on fake data and writes one PNG per state.
//   pnpm visual-check [--hidden] [--only <phase,phase>] [--out <parent directory>]
// Every run writes a new directory under the OS temporary directory (or --out), so a run before and a run after a
// change can be compared. The app must be built first (pnpm build).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeApp, createRun, MAIN, shoot, sleep, startApp } from './lib/visual/harness.mjs';
import { phaseAppearance } from './lib/visual/phaseAppearance.mjs';
import { phaseBrowser } from './lib/visual/phaseBrowser.mjs';
import { phaseCoord } from './lib/visual/phaseCoord.mjs';
import { phaseEditor } from './lib/visual/phaseEditor.mjs';
import { phaseErrors } from './lib/visual/phaseErrors.mjs';
import { phaseExtensions } from './lib/visual/phaseExtensions.mjs';
import { phaseFocus } from './lib/visual/phaseFocus.mjs';
import { phaseNotes } from './lib/visual/phaseNotes.mjs';
import { seedWorkspace } from './lib/visual/seed.mjs';
import { phaseSwarm } from './lib/visual/phaseSwarm.mjs';
import { phaseTasks } from './lib/visual/phaseTasks.mjs';
import { phaseTheme } from './lib/visual/phaseTheme.mjs';
import { phaseProfiles } from './lib/visual/phaseProfiles.mjs';
import { phaseReview } from './lib/visual/phaseReview.mjs';
import { phaseSetup } from './lib/visual/phaseSetup.mjs';
import { phaseWorkspace } from './lib/visual/phaseWorkspace.mjs';

/** The quick command bar open with its hint, and with the preview of a local rule (a pull request link needs no model run). */
async function phaseQuickbar(context) {
  const app = await startApp(context, { name: 'quickbar' });
  try {
    await seedWorkspace(app);
    await app.page.keyboard.press('Meta+t');
    await app.page.getByRole('textbox', { name: 'Command' }).waitFor();
    await sleep(300);
    await shoot(context, app, 'quickbar-open');
    await app.page.getByRole('textbox', { name: 'Command' }).fill('https://github.com/example-org/sample-app/pull/7');
    await app.page.getByTestId('quickbar-preview').waitFor();
    await sleep(300);
    await shoot(context, app, 'quickbar-preview');
    await app.page.keyboard.press('Escape');
  } finally {
    await closeApp(app);
  }
}

const PHASES = {
  empty: phaseWorkspace.empty,
  workspace: phaseWorkspace.populated,
  dialogs: phaseWorkspace.dialogs,
  agents: phaseWorkspace.agents,
  inbox: phaseWorkspace.inbox,
  browser: phaseBrowser,
  profiles: phaseProfiles,
  setup: phaseSetup,
  errors: phaseErrors,
  appearance: phaseAppearance,
  focus: phaseFocus,
  theme: phaseTheme,
  swarm: phaseSwarm,
  review: phaseReview,
  tasks: phaseTasks,
  notes: phaseNotes,
  editor: phaseEditor,
  extensions: phaseExtensions,
  coord: phaseCoord,
  quickbar: phaseQuickbar,
};

const argument = (name) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};

if (!existsSync(MAIN)) {
  console.error('The app is not built: run pnpm build first.');
  process.exit(1);
}

const only = argument('--only')?.split(',');
const run = createRun(argument('--out'));
const context = { run, forceHidden: process.argv.includes('--hidden'), phases: [] };
console.log(`screenshots: ${run.shots}`);
const started = new Date().toISOString();

for (const [name, phase] of Object.entries(PHASES)) {
  if (only && !only.includes(name)) continue;
  const begin = Date.now();
  try {
    await phase(context);
    context.phases.push({ name, ok: true, seconds: Math.round((Date.now() - begin) / 1000) });
  } catch (error) {
    run.note(`phase ${name} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    console.error(error);
    context.phases.push({ name, ok: false, seconds: Math.round((Date.now() - begin) / 1000) });
  }
}

writeFileSync(join(run.shots, 'sources.json'), JSON.stringify({ started, finished: new Date().toISOString(), sources: run.sources, notes: run.notes, phases: context.phases }, null, 2));
run.cleanup();
console.log(`done: ${run.shots}`);
