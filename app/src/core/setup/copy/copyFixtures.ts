import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tempDir as registeredTempDir } from '../../fixtures/tempTrees';
import { CopyEngine, type CopyEngineDeps } from './CopyEngine';
import { nodeCopyFs, type CopyFs } from './fsPort';

/** A value for a fixture that looks like nothing in particular, derived at run time so no secret-shaped literal is in the source. */
export const derived = (label: string): string => `v-${createHash('sha256').update(label).digest('hex').slice(0, 24)}`;

/** A new folder under its real path, so a test that names a path in a setting sees the path the engine resolves it to. `removeTempDirs` removes it. */
export const tempDir = (prefix: string): string => realpathSync(registeredTempDir(`copy-${prefix}`));

export const write = (path: string, content: string, mode?: number): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
};

/** Every file and directory below `root`, relative, with `/` between the parts; links count as entries and are not followed. */
export function listTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      out.push(relative(root, path));
      if (lstatSync(path).isDirectory()) walk(path);
    }
  };
  walk(root);
  return out;
}

export const secretValues = {
  token: derived('env token'),
  key: derived('env key'),
  header: derived('header'),
  mcpEnv: derived('mcp env'),
  urlPassword: derived('url password'),
  account: derived('account'),
};

/** A Claude folder with the allow-listed names, names that must never be copied, and a `.claude.json` with servers. */
export function makeSource(root: string): { folder: string; home: string } {
  const home = join(root, 'home');
  const folder = join(home, '.claude');
  const settings = {
    env: { EDITOR: 'vim', API_TOKEN: secretValues.token, SERVICE_KEY: secretValues.key },
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `${folder}/hooks/pre.sh --check` }] }] },
    statusLine: { type: 'command', command: `${folder}/statusline.sh` },
    other: `${folder}-other/hooks/x`,
    note: 'plain',
  };
  write(join(folder, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  write(join(folder, 'CLAUDE.md'), '# Notes\n');
  write(join(folder, 'skills', 'review', 'SKILL.md'), 'skill');
  write(join(folder, 'skills', 'review', 'nested', 'deep.md'), 'deep');
  write(join(folder, 'commands', 'a.md'), 'command');
  write(join(folder, 'agents', 'b.md'), 'agent');
  write(join(folder, 'hooks', 'pre.sh'), '#!/bin/sh\n', 0o755);
  write(join(folder, 'projects', 'p', 'session.jsonl'), 'never');
  write(join(folder, 'history.jsonl'), 'never');
  write(join(folder, '.credentials.json'), derived('credentials'));
  write(join(folder, 'plugins', 'cache', 'x', 'file'), 'never');
  write(join(folder, 'shell-snapshots', 'snap'), 'never');
  write(join(folder, 'ide', 'lock'), 'never');
  const claudeJson = {
    numStartups: 3,
    oauthAccount: { emailAddress: secretValues.account },
    projects: { '/p': { allowedTools: [] } },
    mcpServers: {
      plain: { type: 'stdio', command: 'node', args: ['server.js'] },
      withEnv: { command: 'node', args: [], env: { TOKEN_VALUE: secretValues.mcpEnv } },
      remote: { type: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: `Bearer ${secretValues.header}` } },
      leaky: { type: 'sse', url: `https://user:${secretValues.urlPassword}@mcp.example.test/sse` },
    },
  };
  write(join(home, '.claude.json'), `${JSON.stringify(claudeJson, null, 2)}\n`);
  write(
    join(folder, 'plugins', 'known_marketplaces.json'),
    JSON.stringify({
      official: { source: { source: 'github', repo: 'owner/plugins' }, installLocation: '/x', lastUpdated: 'now' },
      internal: { source: { source: 'git', url: 'https://git.example.test/team/market.git' } },
      secretive: { source: { source: 'git', url: `https://x:${derived('git password')}@git.example.test/team/m.git` } },
      local: { source: { source: 'directory', path: '/opt/my market' } },
      odd: { source: { source: 'github', repo: '--flag' } },
    }),
  );
  write(
    join(folder, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'tool@official': [{ scope: 'user', installPath: '/x' }], 'proj@internal': [{ scope: 'project', projectPath: '/q' }], 'bad name@official': [{ scope: 'user' }] } }),
  );
  return { folder, home };
}

export interface Rig {
  readonly root: string;
  readonly home: string;
  readonly source: string;
  readonly target: string;
  readonly engine: CopyEngine;
  running: boolean;
}

export function makeRig(options: { fs?: CopyFs; env?: NodeJS.ProcessEnv; others?: CopyEngineDeps['others']; appRoot?: string } = {}): Rig {
  const root = tempDir('rig');
  const { folder, home } = makeSource(root);
  const target = join(root, 'profile', 'claude');
  const rig: Rig = {
    root,
    home,
    source: folder,
    target,
    running: false,
    get engine(): CopyEngine {
      return engine;
    },
  };
  const engine = new CopyEngine({
    fs: options.fs ?? nodeCopyFs,
    home,
    ...(options.appRoot === undefined ? {} : { appRoot: options.appRoot }),
    env: options.env ?? {},
    now: () => new Date('2026-12-07T12:00:00.000Z'),
    target: () => target,
    others: options.others ?? (() => []),
    hasRunningSession: () => rig.running,
  });
  return rig;
}

export { symlinkSync };
