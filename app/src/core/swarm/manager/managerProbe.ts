import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { removeTrees } from '../../fixtures/tempTrees';
import type { SwarmCaller } from '../types';
import type { PlannedWorktree, PreviewInput, StoredCollection, WorkspaceRequest, WorktreeRemoval } from '../workspace/SwarmWorkspaces';
import { SWARM_REPORTS_LINE } from './InMemorySwarmManager';
import type { PersistentSwarmManager, PersistentSwarmManagerDeps } from './PersistentSwarmManager';
import { SwarmStore, type AgentRow } from './SwarmStore';
import { createRig, type ManagerRig } from './testRig';

export const UI: SwarmCaller = { kind: 'ui' };

/** Runs everything that waits on settled promises and on timers of a few milliseconds. */
export const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** A step that waits: `reached` resolves when the code under test arrives, and `release` lets it go on. */
export function hold(): { readonly reached: Promise<void>; readonly arrive: () => Promise<void>; readonly release: () => void } {
  let release!: () => void, arrived!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  return { reached, release, arrive: () => (arrived(), held) };
}

export const swarmOf = (agents: readonly object[], extra: object = {}): object => ({ version: 1, goal: 'Task', budget: { usdTotal: 5 }, repository: { path: '/repo' }, agents, ...extra });

/** Workspaces that make real directories and run no git; a test replaces a method to hold it or to let it fail. */
export function plainWorkspaces(base: string) {
  let made = 0;
  return {
    prepare: vi.fn(async ({ name, workspace }: WorkspaceRequest, _previews: readonly PreviewInput[] = [], planned: (worktree: PlannedWorktree) => void = () => undefined) => {
      const cwd = join(base, `${name}-${++made}`);
      const branch = workspace === 'worktree' ? { branch: `agide/${name}-${made}` } : {};
      if (workspace !== 'scratch') planned({ path: cwd, ...branch });
      mkdirSync(cwd);
      return { kind: workspace, cwd, inputsDir: base, conflicts: [] as { agent: string; files: string[] }[], ...branch, ...(workspace === 'worktree' ? { base: 'abc' } : {}) };
    }),
    removePlanned: vi.fn(async (_repo: string, _base: string, { path }: PlannedWorktree) => rmSync(path, { recursive: true, force: true })),
    collect: vi.fn(async (_swarmId: string, name: string): Promise<StoredCollection> => ({ commits: [], numstat: [{ path: `src/${name}.ts`, added: 1, removed: 0 }], patch: '', patchFile: '', notCollected: [] })),
    removeReadonly: vi.fn(async (_repo: string, cwd: string) => rmSync(cwd, { recursive: true, force: true })),
    removeWorktree: vi.fn(async ({ agent, cwd, branch }: { agent: string; cwd: string; branch: string | undefined }): Promise<WorktreeRemoval> => {
      rmSync(cwd, { recursive: true, force: true });
      return { agent, path: cwd, branch, removed: true, forced: false, branchDeleted: false };
    }),
    removeScratchAndInputs: vi.fn(async () => undefined),
    resolveRepository: vi.fn(async () => ({ root: '/repo', commit: 'abc' })),
    trackedFiles: vi.fn(async () => []),
    hasChanges: async () => true, patchPath: (swarmId: string, name: string) => `/patches/${swarmId}/${name}.patch`,
  };
}

/** Rows of an app that has crashed take no more writes. */
class LiveStore extends SwarmStore {
  live = true;
  override saveSwarm(...args: Parameters<SwarmStore['saveSwarm']>): void {
    if (this.live) super.saveSwarm(...args);
  }
  override saveAgent(...args: Parameters<SwarmStore['saveAgent']>): void {
    if (this.live) super.saveAgent(...args);
  }
}

export interface ManagerProbe extends ManagerRig {
  readonly plain: ReturnType<typeof plainWorkspaces>;
  /** The app dies: its manager hears and writes nothing more, and every process ends. */
  crash(): Promise<void>;
  killRows(): void;
  /** The next run of the app. */
  next(overrides?: Partial<PersistentSwarmManagerDeps>): PersistentSwarmManager;
  /** The state of every agent, with its reason, its cause and what it waits for. */
  view(swarmId: string, manager?: PersistentSwarmManager): Record<string, string>;
  row(name: string): AgentRow;
  meta(name: string): Record<string, unknown>;
  /** The first messages of the processes of an agent, without the line on its reports. */
  starts(name: string): string[];
}

/** The persistent manager with a clock that a test moves, an app that can crash, and workspaces without git. */
export function probe(overrides: Partial<PersistentSwarmManagerDeps> = {}): ManagerProbe {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-probe-')));
  const plain = plainWorkspaces(base);
  const rig = createRig({ timers: 'manual', overrides: { workspaces: plain as unknown as PersistentSwarmManagerDeps['workspaces'], ...overrides } });
  let store = new LiveStore(rig.db);
  let manager = rig.restart({ store });
  onTestFinished(async () => {
    try {
      await rig.close();
    } finally {
      removeTrees(base);
    }
  });
  const row = (name: string): AgentRow => new SwarmStore(rig.db).agents(manager.list({}, UI)[0]!.id).find((entry) => entry.name === name)!;
  return Object.assign(rig, {
    plain,
    manager,
    crash: async () => {
      store.live = false;
      const dead = manager as unknown as { closed: boolean; tick: unknown; unsubscribe: () => void };
      dead.closed = true;
      dead.unsubscribe();
      rig.clock.clearInterval(dead.tick);
      await rig.runtime.dispose();
    },
    killRows: () => {
      store.live = false;
      const dead = manager as unknown as { closed: boolean; shutdownFinished: boolean; tick: unknown; unsubscribe: () => void };
      dead.closed = true;
      dead.shutdownFinished = true;
      dead.unsubscribe();
      rig.clock.clearInterval(dead.tick);
    },
    next: (more: Partial<PersistentSwarmManagerDeps> = {}) => {
      store = new LiveStore(rig.db);
      manager = rig.restart({ store, ...more });
      return manager;
    },
    view: (swarmId: string, of: PersistentSwarmManager = manager) =>
      Object.fromEntries(
        of
          .status(swarmId, UI)
          .agents.map((agent) => [agent.name, [agent.state, agent.reason, agent.interruptedBy, agent.queuedFor === undefined ? undefined : `for ${agent.queuedFor}`].filter((part) => part !== undefined).join(' ')]),
      ),
    row,
    meta: (name: string) => JSON.parse(row(name).result_meta ?? '{}') as Record<string, unknown>,
    starts: (name: string) => rig.runtime.launches.filter((launch) => launch.title === name).map((launch) => launch.firstMessage.replace(`\n\n${SWARM_REPORTS_LINE}`, '')),
  });
}
