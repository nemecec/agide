// State 12: the setup of a fresh default profile. The root starts empty on purpose, so the app creates the isolated default
// profile and its setup folder, the leaves of the steps and their reminders in the inbox.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeApp, expandAll, shoot, sleep, startApp, value } from './harness.mjs';

const STEPS = [
  ['login', 'Sign in to Claude'],
  ['git', 'Set the git identity'],
  ['copy', 'Copy settings from a Claude folder'],
  ['github', 'Sign in to GitHub'],
  ['ssh', 'Choose an ssh key'],
];

export async function phaseSetup(context) {
  const root = join(context.run.data, 'setup-root');
  // A profile with its own folders starts the CLI with a clean environment and an empty Claude folder, so a stand-in that
  // is logged out for every folder makes the login step open at the first start.
  const loggedOut = join(context.run.dir, 'claude-logged-out.sh');
  writeFileSync(loggedOut, '#!/bin/sh\nprintf \'{"loggedIn":false}\\n\'\nexit 1\n');
  chmodSync(loggedOut, 0o755);
  const instance = await startApp(context, { name: 'setup', visible: true, root, profile: 'default', freshDefault: true, env: { AGIDE_CLAUDE_BIN: loggedOut }, size: { width: 1200, height: 800 } });
  try {
    await sleep(2500);
    await expandAll(instance);
    await shoot(context, instance, '12-setup-first-start', { screen: true });
    for (const [id, title] of STEPS.slice(1)) {
      await instance.page.getByRole('treeitem', { name: title }).first().click();
      await sleep(600);
      await shoot(context, instance, `12-setup-step-${id}`);
    }
    await instance.page.getByText('Inbox', { exact: true }).first().click();
    await sleep(600);
    await shoot(context, instance, '12-setup-reminders-in-inbox');
    const status = await value(instance, 'setup_status', {});
    context.run.note(`default profile setup: ${status.steps.map((step) => `${step.id}:${step.state}`).join(' ')}`);
  } finally {
    await closeApp(instance);
  }
}
