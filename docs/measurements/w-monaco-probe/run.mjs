// Runs probe scenarios, one hidden Electron process each, with a user data folder of its own under the scratch folder.
// Usage: node run.mjs <scratch> <app folder> <scenario>...   The environment is a fixed allow-list.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [scratchArg, appArg, ...scenarios] = process.argv.slice(2);
const scratch = resolve(scratchArg);
const electron = createRequire(join(resolve(appArg), 'package.json'))('electron');
const results = join(scratch, 'results');
mkdirSync(results, { recursive: true });
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? '/tmp', LANG: 'en_US.UTF-8', AGIDE_HIDDEN: '1' };

for (const scenario of scenarios) {
  const out = join(results, `${scenario}.json`);
  const userData = join(scratch, 'userdata', scenario);
  rmSync(userData, { recursive: true, force: true });
  mkdirSync(userData, { recursive: true });
  const started = Date.now();
  const child = spawnSync(electron, [join(here, 'main.cjs')], { env: { ...env, W_HTML: join(scratch, 'out', 'index.html'), W_SCENARIO: scenario, W_OUT: out, W_USER_DATA: userData }, encoding: 'utf8', timeout: 180000 });
  let report;
  try { report = JSON.parse(readFileSync(out, 'utf8')); } catch { report = { error: `no result (exit ${child.status}, signal ${child.signal}): ${(child.stderr ?? '').slice(-500)}` }; }
  console.log(`--- ${scenario} (${Date.now() - started} ms wall)`);
  console.log(JSON.stringify(report, null, 1));
  rmSync(userData, { recursive: true, force: true });
}
