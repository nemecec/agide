import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

it('reports the fork child in the startup hook and records the parent in the launch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'import-fork-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const parent = randomUUID();
  const child = randomUUID();
  const flags = ['--resume', parent, '--fork-session', '--session-id', child];
  const hook = { command: 'cat > startup.json' };
  const settings = { hooks: { SessionStart: [{ hooks: [hook] }] } };
  const record = join(dir, 'launches.jsonl');
  execFileSync(process.execPath, [join(import.meta.dirname, 'fake-claude.mjs'), ...flags, '--settings', JSON.stringify(settings)],
    { cwd: dir, env: { FAKE_CLAUDE_RECORD: record }, input: '/exit\r' });
  expect(JSON.parse(readFileSync(record, 'utf8')).args.slice(0, flags.length)).toEqual(flags);
  expect(JSON.parse(readFileSync(join(dir, 'startup.json'), 'utf8'))).toMatchObject({ session_id: child, source: 'resume' });
});
