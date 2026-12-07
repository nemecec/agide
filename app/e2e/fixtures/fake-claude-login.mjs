#!/usr/bin/env node
// A stand-in for `claude` in the setup tests. `auth status` exits 0 when the configuration folder holds the file
// `fake-signed-in`. In a session, a typed line that holds `/login` writes that file, as a finished sign-in would leave
// its credential. Everything else is the session fake of the unit tests.
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const folder = process.env.CLAUDE_CONFIG_DIR ?? '';
const marker = join(folder, 'fake-signed-in');
// A profile with its own folders starts the CLI with a clean environment, so the record path of the test does not arrive.
process.env.FAKE_CLAUDE_RECORD ??= join(folder === '' ? tmpdir() : folder, 'fake-claude-launches.jsonl');

if (args[0] === 'auth' && args[1] === 'status') {
  if (folder !== '' && existsSync(marker)) {
    process.stdout.write(`${JSON.stringify({ loggedIn: true, authMethod: 'fake' })}\n`);
    process.exit(0);
  }
  process.exit(1);
}

process.stdin.on('data', (chunk) => {
  if (folder !== '' && String(chunk).includes('/login')) writeFileSync(marker, 'ok');
});
await import('../../src/core/session/fixtures/fake-claude.mjs');
