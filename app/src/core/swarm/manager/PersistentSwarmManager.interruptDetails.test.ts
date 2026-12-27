import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { PtySessionService } from '../../session/PtySessionService';
import { StreamSpawners } from '../../session/streamSpawner';
import { openStore } from '../../store/Store';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { StreamAgentRuntime } from '../runtime/StreamAgentRuntime';
import { PersistentSwarmManager } from './PersistentSwarmManager';
import { SwarmStore } from './SwarmStore';
import { TreeFolders } from './TreeFolders';

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('PTY forbidden'); } }));
vi.mock('../../isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('signal forbidden'); }, signalProcessGroup: () => { throw new Error('signal forbidden'); } }));
vi.mock('node:child_process', () => ({
  execFileSync: () => { throw new Error('process forbidden'); },
  spawn: () => {
    const child = new EventEmitter();
    const stdout = new PassThrough(), stderr = new PassThrough();
    const emit = (value: object) => stdout.write(JSON.stringify(value) + '\n');
    const stdin = new Writable({
      write(chunk, _encoding, done) {
        for (const line of String(chunk).trim().split('\n')) {
          const input = JSON.parse(line);
          if (input.type === 'user') queueMicrotask(() => emit({ type: 'system', subtype: 'init', session_id: 'fake', permissionMode: 'auto' }));
          if (input.type === 'control_request') queueMicrotask(() => {
            emit({ type: 'control_response', response: { subtype: 'success', request_id: input.request_id, response: {} } });
            if (input.request.subtype === 'interrupt') emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], num_turns: 0, total_cost_usd: 0 });
          });
        }
        done();
      },
      final(done) { stdout.end(); stderr.end(); queueMicrotask(() => child.emit('exit', 0, null)); done(); },
    });
    Object.assign(child, { pid: 12345, stdin, stdout, stderr });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  },
}));

it('keeps the app failure explanation through the stream interrupt result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-interrupt-details-'));
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db), inbox = new InMemoryInboxService(tree);
  const slot = new StreamSpawners();
  const sessions = new PtySessionService({ eventsDir: join(dir, 'events'), claudeBinary: process.execPath, baseEnv: { HOME: dir }, streamSpawner: slot, contributors: () => [runtime.contributor] });
  const runtime = new StreamAgentRuntime({ sessions });
  slot.set(runtime);
  let cap = 0;
  const manager = new PersistentSwarmManager({
    runtime, inbox, store: new SwarmStore(db), folders: new TreeFolders(tree), cap: () => cap, retryDelayMs: false,
    workspaces: { prepare: async () => ({ cwd: dir, conflicts: [] }), removeScratchAndInputs: async () => {} } as never,
    processes: { alive: () => false, commandLine: () => undefined, terminate: () => { throw new Error('signal forbidden'); } },
    onStarted: ({ folderId, sessionId }) => { tree.createLeaf({ parentId: folderId, title: 'a', titleSource: 'app', surfaceType: 'claude-session', surfaceId: sessionId }); },
  });
  try {
    const ui = { kind: 'ui' } as const;
    const { swarmId, folderId } = await manager.start({ definition: { version: 1, goal: 'Task', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt: 'work', workspace: 'scratch' }] } }, ui);
    let parentId: string | null = null;
    for (let i = 0; i < 63; i++) parentId = tree.createFolder({ parentId, title: 'parent', titleSource: 'user' }).id;
    const launch = runtime.launch.bind(runtime);
    vi.spyOn(runtime, 'launch').mockImplementationOnce(async spec => { tree.move(folderId, { parentId }); await launch(spec); });
    const result = vi.fn();
    runtime.subscribe(event => { if (event.type === 'result') result(event.result); });
    cap = 1;
    await manager.send(swarmId, {}, ui);
    await vi.waitFor(() => expect(manager.status(swarmId, ui).agents[0], 'the failed leaf ends its process').toMatchObject({ state: 'failed', reason: 'folder' }));
    expect(result, 'the real runtime received the empty interrupt result').toHaveBeenCalledWith(expect.objectContaining({ errors: [], interrupted: true }));
    expect(inbox.list({})[0]?.details, 'the inbox retains the app explanation').toContain('closer to the top level');
  } finally { await manager.shutdown(); await runtime.dispose(); await sessions.shutdown(); inbox.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
