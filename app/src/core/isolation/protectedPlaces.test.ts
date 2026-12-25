import { judgeDirectories } from './agentLinks';
import type { ResolvedPath } from './launchDirectories';
import { mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { followPath } from './launchDirectories';
import { REVIEW_DIRECTORIES, shieldOf, SRT_PROTECTED } from './protectedPlaces';

let base: string;
beforeEach(() => {
  base = realpathSync(tempDir('protected-places'));
});
afterEach(removeTempDirs);

describe('SRT_PROTECTED', () => {
  it('names what srt protects in and below its working directory only (sandbox-utils.js and macos-sandbox-utils.js of 0.0.83)', () => {
    expect([...SRT_PROTECTED].sort(), 'the dangerous files, the dangerous directories, and the hooks and the configuration of git').toEqual(
      ['.bash_profile', '.bashrc', '.claude/agents', '.claude/commands', '.git/config', '.git/hooks', '.gitconfig', '.gitmodules', '.idea', '.mcp.json', '.profile', '.ripgreprc', '.vscode', '.zprofile', '.zshrc'],
    );
  });
});

describe('REVIEW_DIRECTORIES', () => {
  it('names every directory that the review module makes below the task base', () => {
    const source = readFileSync(join(import.meta.dirname, '..', '..', 'main', 'modules', 'review.ts'), 'utf8');
    const made = [...source.matchAll(/join\(taskBaseDir\(\), '([^']+)'/g)].map((match) => match[1]);
    expect(source.split('taskBaseDir()').length - 1, 'each use of the task base is one of these paths').toBe(made.length);
    expect([...REVIEW_DIRECTORIES].sort(), 'the names').toEqual(made.sort());
  });
});

describe('shieldOf', () => {
  const shield = (...agentRoots: string[]) => shieldOf(() => agentRoots.map((path) => followPath(path)!));

  it('protects each place of srt below a directory at any depth and in any letter case, and the whole .git and .claude', () => {
    const protects = shield();
    for (const place of SRT_PROTECTED) {
      for (const path of [`/w/${place}`, `/w/a/b/${place}`, `/w/${place}/c`, `/w/${place.toUpperCase()}`]) expect(protects('/w', path), path).toBe(true);
    }
    for (const path of ['/w/.git', '/w/.GIT/refs', '/w/.claude/worktrees/x']) expect(protects('/w', path), path).toBe(true);
  });

  it('protects nothing else, and no place that lies in a protected one of the directory itself', () => {
    const protects = shield();
    for (const path of ['/w', '/w/src', '/w/git', '/w/.github', '/w/.gitignore', '/w/.claude.json', '/w/x.git']) expect(protects('/w', path), path).toBe(false);
    expect(protects('/w/.claude/worktrees/x', '/w/.claude/worktrees/x/src'), 'a place in a worktree that the CLI makes below .claude').toBe(false);
    expect(protects('/', '/w/src'), 'a place below the root of the volume').toBe(false);
  });

  it('protects the directories of the review below the task base, also when the base is a link, and only from a directory above them', () => {
    mkdirSync(join(base, 'volume', 'tasks', 'review-checks'), { recursive: true });
    symlinkSync(join(base, 'volume', 'tasks'), join(base, 'tasks'));
    const protects = shield(join(base, 'tasks'));
    const tasks = join(base, 'volume', 'tasks');
    for (const name of REVIEW_DIRECTORIES) {
      expect(protects(tasks, join(tasks, name)), name).toBe(true);
      expect(protects(join(base, 'volume'), join(tasks, name.toUpperCase(), 'p', 'x')), `a checkout below ${name}, from above the task base`).toBe(true);
      expect(protects(join(tasks, name, 'p'), join(tasks, name, 'p', 'x')), `a directory of ${name} itself`).toBe(false);
    }
    expect(protects(tasks, join(tasks, 'worktrees', 'a')), 'a workspace').toBe(false);
    expect(protects(base, join(base, 'review-checks')), 'the same name elsewhere').toBe(false);
  });
});


describe('folded link places', () => {
  const path = (place: string, real: string, link: string = place): ResolvedPath => ({ path: place, place, real: [real], links: [{ place: link, real: ['/volume/tasks'] }] });
  it.each(['/Tasks', '/tasks', '/volume/tasks'])('accepts a workspace below the task base named %s and refuses the base itself', (name) => {
    const root = path(name, '/volume/tasks', name);
    const ground = () => ({ rows: ['/Tasks', '/VOLUME/Tasks'], agentRoots: [root], claude: [], shield: shieldOf(() => [root]) });
    expect(judgeDirectories([path('/tasks/a', '/VOLUME/Tasks/a', '/tasks')], ground)[0]?.astray, 'the workspace').toBeUndefined();
    expect(judgeDirectories([path('/tasks', '/VOLUME/Tasks', '/tasks')], ground)[0]?.astray, 'the base itself').toBeDefined();
  });
  it('recognizes a Claude link through another letter case', () => {
    const own = { ...path('/home/.claude', '/config/claude'), links: [{ place: '/home/.claude', real: ['/config/claude'] }] };
    const directory = { ...path('/home/.Claude/projects', '/CONFIG/Claude/projects'), links: [{ place: '/home/.Claude', real: ['/CONFIG/Claude'] }] };
    expect(judgeDirectories([directory], () => ({ rows: ['/home/.claude', '/config/claude'], agentRoots: [], claude: [own], shield: shieldOf(() => []) }))[0]?.astray, 'the directory of the CLI').toBeUndefined();
  });
});


it('builds comparison areas per pass for directories behind a user link', () => {
  const directories = Array.from({ length: 20 }, (_, i) => ({ path: `/home/work/${i}`, place: `/volume/work/${i}`, real: [`/volume/work/${i}`], links: [{ place: '/home', real: ['/volume'] }] }));
  const flatMap = vi.spyOn(Array.prototype, 'flatMap');
  let calls: number;
  try {
    judgeDirectories(directories, () => ({ rows: [], claude: [], agentRoots: [], shield: () => false }));
    calls = flatMap.mock.calls.length;
  } finally {
    flatMap.mockRestore();
  }
  expect(calls, 'area allocation is independent of the directory list length').toBeLessThan(10);
});
