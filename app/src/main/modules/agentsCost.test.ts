import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { tempDir, removeTempDirs } from '../../core/fixtures/tempTrees';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryInboxService } from '../../core/inbox/InMemoryInboxService';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { LaunchContributors, type LaunchContext } from '../../core/session/launchContributions';
import { projectFolderOf } from '../../core/session/projectFolder';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { SqliteUsageStore } from '../../core/usage/SqliteUsageStore';
import { init } from './agents';

afterEach(() => { vi.useRealTimers(); removeTempDirs(); });

type Kind = 'starts at 0' | 'goes on';

/** What the model knows about a session: the real spend, and the count that its CLI process holds. */
interface Model {
  id: string;
  parent?: Model;
  spent: number;
  count: number;
  lines: number;
  running: boolean;
  /** The app read the cost line of the last process. */
  ended: boolean;
}

/**
 * The app and a CLI that behaves as the probes of 0027 show: a status line at the start and after each turn, and a cost line in
 * the transcript at an ordinary exit. After a resume it starts at 0 or goes on with the last cost line of the transcript it opens.
 */
class World {
  readonly dir = tempDir('agents-cost');
  readonly config = join(this.dir, 'claude');
  readonly project = join(this.config, 'projects', projectFolderOf(realpathSync(this.dir)));
  readonly db = openStore(':memory:');
  readonly tree = new SqliteTreeService(this.db);
  readonly folder = this.tree.createFolder({ titleSource: 'user', title: 'Folder' });
  readonly models: Model[] = [];
  sessions!: FakeSessionService;
  launch!: LaunchContributors;
  handle!: ReturnType<typeof init>;
  private written = 0;

  constructor(readonly kind: Kind) {
    mkdirSync(this.project, { recursive: true });
    this.start();
  }

  start(): void {
    this.sessions = new FakeSessionService(undefined, (id) => existsSync(this.transcript(id)));
    for (const model of this.models) this.adopt(model);
    this.launch = new LaunchContributors();
    this.handle = init({ db: this.db, dataDir: this.dir, commands: new CommandRegistry(), events: createAppEventBus() } as never, {
      tree: this.tree, inbox: new InMemoryInboxService(this.tree), sessions: this.sessions, folderOf: () => this.folder.id, launch: this.launch,
      profile: { settings: () => ({ claudeConfig: { mode: 'profile' }, isolation: { provider: 'host' }, inbox: { retentionDays: 90 }, agents: { keepTranscriptsMb: 0 } }) },
    } as never);
  }

  transcript(id: string): string {
    return join(this.project, id + '.jsonl');
  }

  private adopt(model: Model): void {
    const forkFrom = model.parent && !existsSync(this.transcript(model.id)) ? { forkFrom: model.parent.id } : {};
    this.sessions.adopt({ id: model.id, cwd: this.dir, folderId: this.folder.id, title: model.id, ...forkFrom });
  }

  add(parent?: Model): Model {
    const model: Model = { id: `s${this.models.length}`, ...(parent ? { parent } : {}), spent: 0, count: 0, lines: 0, running: false, ended: false };
    this.models.push(model);
    this.adopt(model);
    return model;
  }

  saved(model: Model): number | undefined {
    const path = existsSync(this.transcript(model.id)) || !model.parent ? this.transcript(model.id) : this.transcript(model.parent.id);
    if (!existsSync(path)) return undefined;
    const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.includes('totalCostUSD'));
    return lines.length ? (JSON.parse(lines.at(-1)!) as { totalCostUSD: number }).totalCostUSD : undefined;
  }

  tick(seconds = 1): void {
    vi.advanceTimersByTime(seconds * 1000);
  }

  private hookDir(model: Model): string {
    return join(this.dir, 'session-events', model.id);
  }

  /** The size differs from write to write, as a clock with coarse steps gives several writes one time. */
  status(model: Model): void {
    const file = join(this.hookDir(model), 'status.snapshot');
    writeFileSync(file + '.next', JSON.stringify({ cost: { total_cost_usd: model.count }, pad: 'x'.repeat(++this.written % 89) }));
    renameSync(file + '.next', file);
  }

  async prepare(model: Model): Promise<void> {
    mkdirSync(this.hookDir(model), { recursive: true });
    const context = { session: this.sessions.get(model.id)!, transcriptConfigDir: this.config, hookDir: this.hookDir(model) };
    await this.launch.list()[0]!.contribute(context as unknown as LaunchContext);
  }

  async resume(model: Model): Promise<void> {
    await this.prepare(model);
    await this.sessions.resume(model.id);
    model.count = this.kind === 'goes on' ? this.saved(model) ?? 0 : 0;
    model.running = true;
    this.status(model);
  }

  turn(model: Model, cost: number): void {
    const path = this.transcript(model.id);
    if (!existsSync(path) && model.parent) {
      const copied = readFileSync(this.transcript(model.parent.id), 'utf8');
      writeFileSync(path, copied);
      model.lines = copied.split('\n').filter((line) => line.includes('assistant')).length;
    }
    model.count += cost;
    model.spent += cost;
    model.lines += 1;
    appendFileSync(path, JSON.stringify({ type: 'assistant', message: { id: `${model.id}-${model.lines}`, usage: { input_tokens: 1 } } }) + '\n');
    this.status(model);
  }

  exit(model: Model, killed: boolean): void {
    model.ended = !killed && this.costLine(model);
    model.running = false;
    this.sessions.exit(model.id);
  }

  /** A session without a prompt has no transcript to write to. */
  private costLine(model: Model): boolean {
    if (!existsSync(this.transcript(model.id))) return false;
    appendFileSync(this.transcript(model.id), JSON.stringify({ type: 'cost-state', totalCostUSD: model.count }) + '\n');
    return true;
  }

  /** The processes end with the app: their exits come after its last read. */
  async restart(crash: boolean, killed: boolean): Promise<void> {
    if (crash) {
      this.tick(31);
      vi.clearAllTimers();
    } else await this.handle.dispose?.();
    for (const model of this.models.filter(({ running }) => running)) {
      if (!killed) this.costLine(model);
      model.running = false;
      model.ended = false;
    }
    this.start();
  }

  /** The figures of the engine, or those of the row while no process of this run has started. */
  shown(model: Model): { costUsd: number; input: number } {
    const totals = this.handle.service.usage!.sessionTotals(model.id) ?? new SqliteUsageStore(this.db).loadTotals(model.id);
    return { costUsd: totals?.costUsd ?? 0, input: totals?.tokens.input ?? 0 };
  }

  async close(): Promise<void> {
    await this.handle.dispose?.();
    this.db.close();
  }
}

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
};

it.each(['goes on', 'starts at 0'] as const)('gives each session its real cost over launches, turns, exits, kills, forks and restarts in any order: the CLI %s', async (kind) => {
  vi.useFakeTimers();
  for (let seed = 1; seed <= 12; seed += 1) {
    const world = new World(kind);
    const next = random(seed);
    const steps: string[] = [];
    const check = (): void => {
      for (const model of world.models) {
        const shown = world.shown(model);
        expect(shown.costUsd, `seed ${seed}, cost of ${model.id} after ${steps.join(', ')}`).toBeCloseTo(model.spent, 6);
        expect(shown.input, `seed ${seed}, tokens of ${model.id} after ${steps.join(', ')}`).toBe(model.lines);
      }
    };
    world.add();
    for (let step = 0; step < 60; step += 1) {
      const model = world.models[Math.floor(next() * world.models.length)]!;
      const cost = Math.ceil(next() * 40) / 100;
      const choice = next();
      if (choice < 0.05) {
        const parent = next() < 0.5 && existsSync(world.transcript(model.id)) ? model : undefined;
        if (world.models.length < 5) steps.push(`${world.add(parent).id} from ${parent?.id ?? 'nothing'}`);
      } else if (choice < 0.13) {
        const [crash, killed] = [next() < 0.4, next() < 0.5];
        steps.push(`${crash ? 'crash' : 'quit'}${killed ? ' with kills' : ''}`);
        await world.restart(crash, killed);
      } else if (!model.running && choice < 0.2) {
        steps.push(`${model.id} fails to start`);
        await world.prepare(model);
        world.tick(31);
      } else if (!model.running) {
        steps.push(`${model.id} starts`);
        // The app can miss the status line of the start. Then the start follows from the saved count, when an exit was the last end.
        const saved = world.saved(model) ?? 0;
        const missed = next() < 0.3 && model.ended && (kind === 'goes on' || cost < saved);
        await world.resume(model);
        if (missed) {
          steps.push(`${model.id} spends ${cost} unseen`);
          world.turn(model, cost);
        }
        if (next() < 0.1) {
          steps.push(`${model.id} closes at once`);
          world.exit(model, false);
        }
      } else if (choice < 0.75) {
        steps.push(`${model.id} spends ${cost}`);
        world.turn(model, cost);
      } else {
        const killed = next() < 0.5;
        steps.push(`${model.id} ${killed ? 'is killed' : 'exits'}`);
        world.exit(model, killed);
      }
      world.tick();
      check();
    }
    await world.close();
  }
}, 30_000);
