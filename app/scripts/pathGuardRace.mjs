// Manual measurement of the parent-swap race of the mount path guard (0044 sections 4.9 and 12, C7). It is no test and no part of
// any default command. A sibling process swaps a directory of a throwaway mount for a link to a directory outside it and back as
// fast as it can, while the guard reads a file below that directory and lists the directory itself. The table counts the answers
// that held outside text or an outside name (leaks), the answers `changed`, the other refusals and the calls that threw.
// The race is narrowed and not closed: read leaks are rare, listing leaks are still seen in some runs, and a throw is a bug.
// Usage: node scripts/pathGuardRace.mjs [seconds]   (default 20; the exit code is 1 when a call threw)
// The script makes its directory below the system temporary directory and removes it at the end; it signals no process but
// its own child, by its process id, and only when the child outlives the run by five seconds.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';

const seconds = Number(process.argv[2] ?? 20);
if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('the first argument is the run time in seconds');

const SWAPPER = `
import { renameSync, symlinkSync, unlinkSync } from 'node:fs';
const [dir, aside, outside, ms] = process.argv.slice(1);
const end = Date.now() + Number(ms);
let swaps = 0;
while (Date.now() < end) {
  try { renameSync(dir, aside); symlinkSync(outside, dir); unlinkSync(dir); renameSync(aside, dir); swaps += 1; } catch { /* a step lost the race; go on */ }
}
console.log(swaps);
`;

const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', server: { middlewareMode: true, hmr: false, watch: null } });
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'agide-path-guard-race-')));
try {
  const { NodePathGuard } = await server.ssrLoadModule(join(import.meta.dirname, '..', 'src', 'core', 'mounts', 'NodePathGuard.ts'));
  const root = join(base, 'vault');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'd'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'd', 'f.txt'), 'inside');
  writeFileSync(join(outside, 'f.txt'), 'outside text');
  writeFileSync(join(outside, 'outside-name'), '');

  const guard = new NodePathGuard();
  const identity = await guard.identity(root);
  const mount = { realPath: identity.realPath, device: identity.device, inode: identity.inode, showHidden: false };
  const swapper = spawn(process.execPath, ['--input-type=module', '-e', SWAPPER, join(root, 'd'), join(root, 'd-aside'), outside, String(seconds * 1000 + 500)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let swaps = '';
  swapper.stdout.on('data', (chunk) => (swaps += chunk));
  const finished = new Promise((resolve) => swapper.on('close', resolve));
  const watchdog = setTimeout(() => swapper.kill(), seconds * 1000 + 5000);

  const tally = () => ({ calls: 0, answered: 0, leaks: 0, changed: 0, refused: 0, threw: 0 });
  const rows = { reads: tally(), lists: tally() };
  const measure = async (row, call, leaked) => {
    row.calls += 1;
    try {
      const answer = await call();
      if (answer.ok) {
        row.answered += 1;
        if (leaked(answer)) row.leaks += 1;
      } else if (answer.reason === 'changed') row.changed += 1;
      else row.refused += 1;
    } catch {
      row.threw += 1;
    }
  };
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await measure(rows.reads, () => guard.readText(mount, 'd/f.txt', 1024, { agent: true }), (read) => read.text !== 'inside');
    await measure(rows.lists, () => guard.list(mount, 'd'), (listed) => listed.entries.some((entry) => entry.name === 'outside-name'));
  }
  await finished;
  clearTimeout(watchdog);

  console.log(`platform ${process.platform}, node ${process.version}, ${String(seconds)} s, swaps of the directory: ${swaps.trim()}\n`);
  console.log('| Mode | Calls | Answered | Leaks | Changed | Other refusals | Threw |');
  console.log('|---|---|---|---|---|---|---|');
  for (const [name, row] of Object.entries(rows)) console.log(`| ${name} | ${row.calls} | ${row.answered} | ${row.leaks} | ${row.changed} | ${row.refused} | ${row.threw} |`);
  if (rows.reads.threw + rows.lists.threw > 0) process.exitCode = 1;
} finally {
  await server.close();
  rmSync(base, { recursive: true, force: true });
}
