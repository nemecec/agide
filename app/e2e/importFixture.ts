import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { projectFolderOf } from '../src/core/session/projectFolder';
import { profilePaths } from '../src/core/profile/paths';

export function importFixture() {
  const root = mkdtempSync(join(tmpdir(), 'agide-import-'));
  const home = join(root, 'home');
  const data = join(root, 'data');
  const cwd = join(home, 'work');
  const accountUuid = randomUUID();
  const email = createHash('sha256').update(accountUuid).digest('hex').slice(0, 12) + '@' + 'example.invalid';
  const cli = join(home, '.claude');
  const swap = join(home, '.claude-swap-backup');
  const extra = join(root, 'extra');
  mkdirSync(cwd, { recursive: true });
  function put(path: string, value: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, { mode: 0o600 });
  }
  function transcript(folder: string, title: string, entrypoint = 'cli') {
    const sessionId = randomUUID();
    const records = [
      { type: 'user', sessionId, cwd, entrypoint, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Fixture question' } },
      { type: 'custom-title', customTitle: title },
    ];
    put(join(folder, 'projects', projectFolderOf(cwd), sessionId + '.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
    return sessionId;
  }
  const title = '<b>Review</b>';
  const id = transcript(cli, title);
  const archived = transcript(cli, 'Older session', 'claude-desktop');
  transcript(join(swap, 'sessions', 'secondary'), 'Plan changes');
  transcript(extra, 'Added place');
  put(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, organizationName: 'Sample group', accountUuid } }));
  const metadata = join(swap, 'desktop', 'desk', 'claude-code-sessions', accountUuid, 'org');
  put(join(metadata, 'local_archive.json'), JSON.stringify({ cliSessionId: archived, title: 'Archived desktop', isArchived: true }));
  put(join(metadata, 'local_empty.json'), JSON.stringify({ cliSessionId: randomUUID(), title: 'Empty desktop' }));
  const login = 'target-' + email;
  const setTargetLogin = () => put(join(profilePaths(data, 'default').claude, '.claude.json'), JSON.stringify({
    oauthAccount: { emailAddress: login, accountUuid: randomUUID() },
  }));
  const launchesFile = join(profilePaths(data, 'default').claude, 'fake-claude-launches.jsonl');
  return { root, data, home, cwd, extra, title, email, login, setTargetLogin, id, launchesFile };
}
