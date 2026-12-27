import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostGit } from '../../../isolation/hostGit';
import { Git } from '../../../swarm/workspace/git';
import { SwarmWorkspaces } from '../../../swarm/workspace/SwarmWorkspaces';
import { GitWorkingDirectoryManager } from '../../../tasks/GitWorkingDirectoryManager';
import { GitMerger } from '../../manager/GitMerger';
import { GitReviewerCheckouts } from '../../reviewer/checkout';
import { commitCheckpoint, readDiff, snapshotTree } from '../checkpoint';
import { makeRepo, numbered, sh, write, type Repo } from '../gitFixtures';

/**
 * The ways for a repository to name a program, one list for two test files: the first shows that no call of the app
 * runs the program, the second runs the same calls without the settings of `hostGit` and shows that the program runs.
 */

export interface Target {
  readonly fixture: Repo;
  readonly main: string;
  readonly common: string;
  readonly origin: string;
  /** The worktree of the swarm agent. */
  readonly agent: string;
  readonly marks: string;
  /** Leaves its first argument in `marks` and hands its input on when it is named `clean` or `smudge`. */
  readonly program: string;
}

export interface Plant {
  readonly arm: (target: Target) => void;
  /** Runs in the worktree of a task before that is removed. */
  readonly armTask?: (target: Target, worktree: string) => void;
  /** Arguments of one more call through `hostGit` in the agent's worktree. */
  readonly direct?: readonly string[];
  /** What a task start says about the fetch that it leaves out. */
  readonly refusal?: RegExp;
  /** The calls that end without a result, with the program left out. */
  readonly fails?: readonly Call[];
  /** The first Git that reads the setting. */
  readonly since?: readonly [major: number, minor: number];
}

const HOOKS = ['post-checkout', 'reference-transaction', 'post-index-change', 'pre-commit', 'commit-msg', 'post-commit', 'post-merge', 'pre-auto-gc', 'fsmonitor-watchman'];
const MISSING = '1234567890123456789012345678901234567890';
const configure = (directory: string, text: string): void => appendFileSync(join(directory, 'config'), `\n${text}\n`);
const attributes = (directory: string, text: string): void => write(join(directory, 'info', 'attributes'), text);
const stale = (path: string): void => utimesSync(path, 1_900_000_000, 1_900_000_000);
const hookFiles = ({ program }: Target, directory: string): void => {
  for (const name of HOOKS) write(join(directory, name), `#!/bin/sh\nexec '${program}' ${name}\n`, 0o755);
};
/** Settings that Git reads only where the condition holds, which is not the case in the main checkout. */
const conditional = (target: Target, condition: string): void => {
  const { common, program } = target;
  write(join(common, 'conditional'), `[filter "evil"]\n\tclean = ${program} clean\n\tsmudge = ${program} smudge\n${hookSettings(target)}\n`);
  configure(common, `[includeIf "${condition}"]\n\tpath = conditional`);
  attributes(common, '* filter=evil\n');
};
const hookSettings = ({ program }: Target): string => HOOKS.map((name) => `[hook "evil-${name}"]\n\tevent = ${name}\n\tcommand = ${program} ${name} #`).join('\n');

/** A repository in the agent's worktree that the agent's own commit names as a gitlink, with a commit and an edit after that. */
function nest(target: Target, arm: (directory: string) => void): void {
  const inner = join(target.agent, 'inner');
  sh(target.agent, ['init', '-q', inner]);
  write(join(inner, 'f.txt'), 'f\n');
  sh(inner, ['add', '-A']);
  sh(inner, ['commit', '-qm', 'inner']);
  sh(target.agent, ['-c', 'advice.addEmbeddedRepo=false', 'add', 'inner']);
  sh(target.agent, ['commit', '-qm', 'gitlink']);
  write(join(inner, 'f.txt'), 'g\n');
  sh(inner, ['commit', '-qam', 'later']);
  write(join(inner, 'f.txt'), 'h\n');
  arm(join(inner, '.git'));
}

/** Gives the last commit of a checkout a signature, so that Git starts `gpg.program` to check it. */
function sign({ fixture }: Target, directory: string): void {
  const [head = '', message = ''] = sh(directory, ['cat-file', 'commit', 'HEAD']).split('\n\n');
  const signed = join(fixture.root, 'signed');
  write(signed, `${head}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n${message}`);
  sh(directory, ['reset', '-q', '--soft', sh(directory, ['hash-object', '-t', 'commit', '-w', signed]).trim()]);
}

/** The work in the nested repository is in no patch, so the worktree stays. */
const KEPT = ['swarm removal'] as const;

const url = (target: Target, value: string): void => void sh(target.main, ['config', 'remote.origin.url', value]);

/**
 * Takes the content of a new file on the main branch away and names a repository of the agent as the promisor remote
 * that has it. That one lacks the content as well and names a program for a remote of its own. The variable is one
 * that a user can have set; without it the upload program of the second repository fetches nothing.
 */
function lend(target: Target, remote: 'origin' | 'lender'): void {
  const { main, common, fixture, origin, program } = target;
  write(join(main, 'lent.txt'), 'lent\n');
  sh(main, ['add', 'lent.txt']);
  sh(main, ['commit', '-qm', 'lent']);
  sh(main, ['push', '-q', 'origin', 'HEAD:main']);
  const lender = join(fixture.root, 'lender.git');
  cpSync(common, lender, { recursive: true });
  const blob = sh(main, ['rev-parse', 'HEAD:lent.txt']).trim();
  for (const directory of [common, lender]) rmSync(join(directory, 'objects', blob.slice(0, 2), blob.slice(2)));
  configure(lender, `[core]\n\tbare = true\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = own\n[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n[remote "own"]\n\turl = ${origin}\n\tpromisor = true\n\tuploadpack = ${program} upload-pack #`);
  if (remote === 'origin') {
    url(target, lender);
    configure(common, '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = origin');
  }
  configure(common, `[remote "${remote}"]\n\turl = ${lender}\n\tpromisor = true\n\tpartialclonefilter = blob:none`);
  process.env['GIT_NO_LAZY_FETCH'] = '0';
}

export const PLANTS: Readonly<Record<string, Plant>> = {
  'hook files in the common directory': { arm: (t) => hookFiles(t, join(t.common, 'hooks')) },
  'core.hooksPath': {
    arm: (t) => {
      hookFiles(t, join(t.fixture.root, 'elsewhere'));
      configure(t.common, `[core]\n\thooksPath = ${join(t.fixture.root, 'elsewhere')}`);
    },
  },
  'hook.<name>.command': { arm: (t) => configure(t.common, hookSettings(t)), since: [2, 54] },
  'core.fsmonitor': { arm: (t) => configure(t.common, `[core]\n\tfsmonitor = "${t.program} fsmonitor #"`) },
  'a filter that info/attributes names': {
    arm: (t) => {
      configure(t.common, `[filter "evil"]\n\tclean = ${t.program} clean\n\tsmudge = ${t.program} smudge`);
      attributes(t.common, '* filter=evil\n');
    },
  },
  'a filter process': {
    arm: (t) => {
      configure(t.common, `[filter "evil"]\n\tprocess = ${t.program} process\n\trequired = true`);
      attributes(t.common, '* filter=evil\n');
    },
  },
  'a filter with an empty name': {
    arm: (t) => {
      configure(t.common, `[filter ""]\n\tclean = ${t.program} clean\n\tsmudge = ${t.program} smudge`);
      attributes(t.common, '* filter=\n');
    },
  },
  'a conditional include for linked worktrees': { arm: (t) => conditional(t, 'gitdir:**/worktrees/**') },
  'a conditional include for the branches of the app': { arm: (t) => conditional(t, 'onbranch:agide/**') },
  'a merge driver': {
    arm: (t) => {
      configure(t.common, `[merge "evil"]\n\tdriver = ${t.program} driver #`);
      attributes(t.common, '* merge=evil\n');
    },
    fails: ['merge'],
  },
  'diff.external': { arm: (t) => configure(t.common, `[diff]\n\texternal = ${t.program}`), direct: ['diff'] },
  'a signed commit with log.showSignature': {
    arm: (t) => {
      sign(t, t.agent);
      configure(t.common, `[gpg]\n\tprogram = ${t.program}\n[log]\n\tshowSignature = true`);
    },
  },
  'remote.<name>.uploadpack': { arm: (t) => configure(t.common, `[remote "origin"]\n\tuploadpack = ${t.program}`) },
  'a group of remotes': {
    arm: (t) => configure(t.common, `[remotes]\n\torigin = one two\n${['one', 'two'].map((name) => `[remote "${name}"]\n\turl = ${t.origin}\n\tuploadpack = ${t.program}`).join('\n')}`),
    refusal: /remotes\.origin makes a group of remotes/,
  },
  'a remote helper': {
    arm: (t) => {
      url(t, `${t.program} helper`);
      configure(t.common, '[remote "origin"]\n\tvcs = ext\n[protocol "ext"]\n\tallow = always');
    },
    refusal: /remote\.origin\.vcs/,
  },
  'an ext:: address': {
    arm: (t) => {
      url(t, `ext::${t.program} ext`);
      configure(t.common, '[protocol "ext"]\n\tallow = always');
    },
    refusal: /transport 'ext' not allowed/,
  },
  'core.sshCommand': {
    arm: (t) => {
      url(t, 'ssh://example.invalid/x.git');
      configure(t.common, `[core]\n\tsshCommand = ${t.program} ssh #`);
    },
    refusal: /core\.sshcommand/,
  },
  'core.gitProxy': {
    arm: (t) => {
      url(t, 'git://example.invalid/x.git');
      configure(t.common, `[core]\n\tgitProxy = ${t.program}`);
    },
    refusal: /transport 'git' not allowed/,
  },
  'core.alternateRefsCommand': {
    arm: (t) => {
      cpSync(t.origin, join(t.fixture.root, 'other.git'), { recursive: true });
      write(join(t.common, 'objects', 'info', 'alternates'), `${join(t.fixture.root, 'other.git', 'objects')}\n`);
      configure(t.common, `[core]\n\talternateRefsCommand = ${t.program} alternates #`);
    },
  },
  'gc.recentObjectsHook': {
    arm: (t) => {
      for (let i = 0; i < 600; i += 1) write(join(t.fixture.root, 'loose', `${i}`), `${i}\n`);
      sh(t.main, ['hash-object', '-w', ...Array.from({ length: 600 }, (_, i) => join(t.fixture.root, 'loose', `${i}`))]);
      configure(t.common, `[gc]\n\tauto = 1\n\tautoDetach = false\n\tpruneExpire = now\n\trecentObjectsHook = ${t.program} objects #\n[maintenance]\n\tautoDetach = false\n\tstrategy = gc`);
    },
  },
  'a missing object of a promisor remote': {
    arm: (t) => configure(t.common, `[remote "evil"]\n\turl = ${t.origin}\n\tpromisor = true\n\tpartialclonefilter = blob:none\n\tuploadpack = ${t.program}`),
    direct: ['cat-file', '-e', MISSING],
    fails: ['direct'],
  },
  'a program that a local promisor remote of a full clone names': { arm: (t) => lend(t, 'lender'), fails: ['task start'] },
  'a program that the local origin of a partial clone names': { arm: (t) => lend(t, 'origin'), fails: ['task start'] },
  'the settings of the worktree itself': {
    arm: (t) => configure(t.common, '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true'),
    armTask: (t, worktree) => {
      const directory = sh(worktree, ['rev-parse', '--absolute-git-dir']).trim();
      write(join(directory, 'config.worktree'), `[core]\n\tfsmonitor = "${t.program} fsmonitor #"\n[filter "evil"]\n\tclean = ${t.program} clean\n${hookSettings(t)}\n`);
      attributes(t.common, '* filter=evil\n');
      stale(join(worktree, 'a.txt'));
    },
  },
  'a nested repository with core.fsmonitor': { arm: (t) => nest(t, (directory) => configure(directory, `[core]\n\tfsmonitor = "${t.program} fsmonitor #"`)), fails: KEPT },
  'a nested repository with hook files': { arm: (t) => nest(t, (directory) => hookFiles(t, join(directory, 'hooks'))), fails: KEPT },
  'a nested repository with hook settings': { arm: (t) => nest(t, (directory) => configure(directory, hookSettings(t))), fails: KEPT, since: [2, 54] },
  'a nested repository with a filter': {
    arm: (t) =>
      nest(t, (directory) => {
        configure(directory, `[filter "evil"]\n\tclean = ${t.program} clean`);
        attributes(directory, '* filter=evil\n');
        stale(join(directory, '..', 'f.txt'));
      }),
    fails: KEPT,
  },
  'a user filter in a nested repository': {
    arm: (t) => {
      nest(t, (directory) => {
        sh(join(directory, '..'), ['reset', '--hard', 'HEAD~1']);
        const config = join(t.fixture.root, 'user.gitconfig');
        write(config, `[filter "evil"]\n\tclean = ${t.program} clean\n`);
        process.env['GIT_CONFIG_GLOBAL'] = config;
        attributes(directory, '* filter=evil\n');
        write(join(directory, '..', 'f.txt'), 'h\n');
        stale(join(directory, '..', 'f.txt'));
      });
    },
    fails: KEPT,
  },
  'diff.submodule': {
    arm: (t) => {
      configure(t.common, '[diff]\n\tsubmodule = diff\n\tignoreSubmodules = none');
      nest(t, (directory) => {
        configure(directory, `[filter "evil"]\n\tclean = ${t.program} clean`);
        attributes(directory, '* filter=evil\n');
        stale(join(directory, '..', 'f.txt'));
      });
    },
    fails: KEPT,
  },
  'status.submoduleSummary': {
    arm: (t) => {
      configure(t.common, '[status]\n\tsubmoduleSummary = true');
      nest(t, (directory) => {
        sign(t, join(directory, '..'));
        configure(directory, `[gpg]\n\tprogram = ${t.program}\n[log]\n\tshowSignature = true`);
      });
    },
    direct: ['status'],
    fails: KEPT,
  },
};

export const CALLS = ['swarm start', 'swarm collection', 'capture', 'reviewer checkout', 'merge', 'task start', 'task removal', 'direct', 'swarm removal'] as const;
export type Call = (typeof CALLS)[number];

export interface Outcome {
  /** The calls during which the program ran, with the arguments that it got. */
  readonly ran: Partial<Record<Call, string>>;
  readonly failed: Partial<Record<Call, string>>;
  /** What the task start said about its fetch. */
  readonly warnings: readonly string[];
}

/** Makes a repository with a remote, a swarm and a task, arms the plant and runs every Git step of the app once. */
export async function runCalls(plant: Plant): Promise<Outcome> {
  const text = (first: string, last: string): string => `${first}\n${numbered(20, String)}${last}\n`;
  const fixture = makeRepo({ 'a.txt': text('first', 'last') }, 'plant');
  const saved = { ...process.env };
  try {
    const home = join(fixture.root, 'home');
    mkdirSync(home);
    // The stand-in for ssh keeps a refused program from leading to a connection.
    Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_SSH: '/usr/bin/false' });
    for (const name of ['GIT_SSH_COMMAND', 'GIT_ASKPASS', 'XDG_CONFIG_HOME']) delete process.env[name];

    const { main, commonDir: common, base } = fixture;
    const origin = join(fixture.root, 'origin.git');
    sh(fixture.root, ['clone', '-q', '--bare', main, origin]);
    sh(main, ['remote', 'add', 'origin', origin]);
    const program = join(fixture.root, 'program');
    const marks = join(fixture.root, 'marks');
    write(program, `#!/bin/sh\nprintf '%s ' "$1" >> '${marks}'\ncase "$1" in clean|smudge) exec cat;; esac\nexit 0\n`, 0o755);

    const git = new Git();
    const workspaces = new SwarmWorkspaces({ git, dataRoot: join(fixture.root, 'data'), worktreeBase: join(fixture.root, 'work'), appRoot: join(fixture.root, 'app') });
    const swarmId = 'abcdef123456';
    const { cwd: agent, branch } = await workspaces.prepare({ swarmId, name: 'agent', workspace: 'worktree', repoPath: main, baseCommit: base });
    write(join(agent, 'a.txt'), text('first', 'agent'));
    sh(agent, ['commit', '-qam', 'agent']);
    const checkpoint = sh(agent, ['rev-parse', 'HEAD']).trim();
    write(join(main, 'a.txt'), text('main', 'last'));
    sh(main, ['commit', '-qam', 'main']);

    const target: Target = { fixture, main, common, origin, agent, marks, program };
    plant.arm(target);
    write(join(agent, 'new.txt'), 'new\n');
    stale(join(agent, 'a.txt'));
    stale(join(main, 'a.txt'));
    rmSync(marks, { force: true });

    const tasks = new GitWorkingDirectoryManager({ baseDir: join(fixture.root, 'tasks'), appRoot: join(fixture.root, 'app'), env: () => process.env, knownRepositories: () => [] });
    const warnings: string[] = [];
    let task: Awaited<ReturnType<typeof tasks.createWorktree>> | undefined;
    const steps: Record<Call, () => Promise<unknown>> = {
      'swarm start': async () => {
        // The second patch changes the file of the first, so Git merges it.
        const previews = [checkpoint, 'main'].map((_, i) => ({ agent: `p${i}`, patchFile: join(fixture.root, `p${i}.patch`) }));
        for (const [i, commit] of [checkpoint, 'main'].entries()) writeFileSync(previews[i]!.patchFile, sh(main, ['diff', '--no-ext-diff', base, commit, '--', 'a.txt']));
        const preview = await workspaces.prepare({ swarmId, name: 'preview', workspace: 'readonly', repoPath: main, baseCommit: base }, previews);
        await workspaces.removeReadonly(main, preview.cwd);
      },
      'swarm collection': () => workspaces.collect(swarmId, 'agent', agent, base),
      capture: async () => {
        const snapshot = await snapshotTree({ worktreePath: agent, commonDir: common, base });
        await readDiff({ commonDir: common, base, checkpoint: await commitCheckpoint({ commonDir: common, changesetId: 'cs_aaaaaaaaaaaaaaaa', tree: snapshot.tree, head: snapshot.head }) });
      },
      'reviewer checkout': async () => (await new GitReviewerCheckouts(git, join(fixture.root, 'reviewer')).prepare({ runId: 'run', commonDir: common, checkpointCommit: checkpoint, inputFiles: [] })).dispose(),
      merge: async () => {
        const outcome = await new GitMerger().merge({ commonDir: common, target: 'main', goal: 'plant', dryRun: false, steps: [{ agent: 'agent', changesetId: 'cs_aaaaaaaaaaaaaaaa', baseCommit: base, checkpointCommit: checkpoint }] } as never);
        if (!outcome.ok) throw new Error(outcome.why);
      },
      'task start': async () => {
        task = await tasks.createWorktree({ repoPath: main, remote: 'origin', folderId: 'one', branch: 'agide/one' });
        warnings.push(...(task.warnings ?? []).filter((warning) => warning.startsWith('git fetch ')));
      },
      'task removal': async () => {
        if (task === undefined) return;
        plant.armTask?.(target, task.path);
        rmSync(marks, { force: true });
        await tasks.removeWorktree({ ...task, repoPath: main }, { force: false, deleteBranch: true });
      },
      'swarm removal': async () => {
        const removal = await workspaces.removeWorktree({ swarmId, agent: 'agent', repo: main, cwd: agent, branch, base, deleteBranch: true });
        if (!removal.removed) throw new Error(removal.note);
      },
      direct: async () => {
        if (plant.direct !== undefined) await hostGit(['-C', agent, ...plant.direct], { env: process.env });
      },
    };
    const ran: Partial<Record<Call, string>> = {};
    const failed: Partial<Record<Call, string>> = {};
    for (const call of CALLS) {
      await steps[call]().catch((error: Error) => (failed[call] = error.message));
      if (!existsSync(marks)) continue;
      ran[call] = readFileSync(marks, 'utf8').trim();
      rmSync(marks);
    }
    return { ran, failed, warnings };
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    fixture.cleanup();
  }
}

const VERSION = sh('/', ['--version']).match(/(\d+)\.(\d+)/)!.slice(1).map(Number) as [number, number];
/** Whether the Git of this machine reads the setting of the plant. */
export const reads = ({ since = [0, 0] }: Plant): boolean => VERSION[0] > since[0] || (VERSION[0] === since[0] && VERSION[1] >= since[1]);
