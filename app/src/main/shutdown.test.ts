import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { QUIT_WAIT_MS } from '../core/janitor/Janitor';
import { disposeAll, MODULE_DISPOSAL, MODULE_DISPOSAL_DEADLINE_MS, QUIT_DEADLINE_MS } from './disposeAll';
import { quitGate, relaunchArgs } from './quitGate';
afterEach(() => vi.useRealTimers());
it('disposes every handle in reverse order and reports failures', async () => {
  const order: number[] = [];
  const handles = [0, 1, 2].map(n => ({ dispose: async () => { order.push(n); if (n > 0) throw Error(String(n)); } }));
  await expect(disposeAll(handles), 'errors reach the caller').rejects.toBeInstanceOf(AggregateError);
  expect(order, 'dependencies remain alive until their turn').toEqual([2, 1, 0]);
});
it('holds repeated quits until disposal completes', async () => {
  let resolve!: () => void;
  const dispose = vi.fn(() => new Promise<void>(r => { resolve = r; }));
  const exit = vi.fn(); const event = { preventDefault: vi.fn() };
  const gate = quitGate({ dispose, exit, report: vi.fn(), deadlineMs: 100 });
  gate.quit(event); gate.quit(event); gate.quit(event);
  await Promise.resolve();
  expect(dispose, 'disposal starts once').toHaveBeenCalledTimes(1);
  expect(event.preventDefault, 'every quit is held').toHaveBeenCalledTimes(3);
  expect(exit, 'exit waits').not.toHaveBeenCalled();
  resolve(); await new Promise(r => setTimeout(r, 0));
  expect(exit, 'exit follows disposal').toHaveBeenCalledTimes(1);
});
it('exits at the deadline when disposal hangs', async () => {
  vi.useFakeTimers(); const exit = vi.fn(); const report = vi.fn();
  const gate = quitGate({ dispose: () => new Promise(() => {}), exit, report, deadlineMs: 100 });
  gate.quit({ preventDefault() {} }); await vi.advanceTimersByTimeAsync(100);
  expect(exit, 'deadline exits').toHaveBeenCalledTimes(1);
  expect(report, 'unfinished disposal is reported').toHaveBeenCalledTimes(1);
});

it('uses the application dependency order and budgets even when every disposal hangs', async () => {
  vi.useFakeTimers();
  expect(MODULE_DISPOSAL.map(handle => handle.name), 'application handles in dependency order').toEqual(['profile', 'tree', 'mcp', 'hooks', 'permissions', 'session references', 'sessions', 'layout', 'theme', 'inbox', 'ask', 'access', 'browser', 'extensions', 'agents', 'tasks', 'swarm', 'coord', 'review', 'notes', 'mounts', 'files', 'setup', 'assistant', 'proposals', 'readers', 'janitor', 'quickbar', 'imports', 'editor commands']);
  expect(MODULE_DISPOSAL.find(handle => handle.name === 'review')?.timeoutMs, 'review can finish a git call and stop its reviewers').toBeGreaterThan(60_000);
  expect(MODULE_DISPOSAL.find(handle => handle.name === 'swarm')?.timeoutMs, 'several unresponsive swarms can stop').toBeGreaterThanOrEqual(60_000);
  expect(MODULE_DISPOSAL.find(handle => handle.name === 'janitor')?.timeoutMs, 'a cleanup gets the time that the janitor waits for it at quit').toBeGreaterThan(QUIT_WAIT_MS);
  const total = MODULE_DISPOSAL.reduce((sum, handle) => sum + handle.timeoutMs, 0);
  expect(total, 'module deadline leaves room after all handle limits').toBeLessThan(MODULE_DISPOSAL_DEADLINE_MS);
  expect(MODULE_DISPOSAL_DEADLINE_MS + 5 * 5_000, 'outer handles also fit before quit').toBeLessThan(QUIT_DEADLINE_MS);
  const order: string[] = []; const report = vi.fn(); const exit = vi.fn();
  const gate = quitGate({ deadlineMs: QUIT_DEADLINE_MS, report, exit, dispose: () => disposeAll(MODULE_DISPOSAL.map(spec => ({ ...spec, dispose: () => { order.push(spec.name); return new Promise<void>(() => {}); } }))) });
  gate.quit({ preventDefault() {} });
  await vi.advanceTimersByTimeAsync(total + 1);
  expect(order, 'every handle gets its turn in reverse order').toEqual([...MODULE_DISPOSAL].reverse().map(handle => handle.name));
  expect(report.mock.calls[0]?.[0].errors.map((error: Error) => error.message), 'each timeout identifies its handle').toEqual(order.map(name => `disposal deadline reached: ${name}`));
  expect(exit, 'all deadlines complete before forced quit').toHaveBeenCalledOnce();
});

it('names the modules in the order in which the app starts them', () => {
  const source = readFileSync(join(import.meta.dirname, 'modules.ts'), 'utf8');
  expect([...source.matchAll(/\bkeep\('([^']+)'/g)].map(match => match[1]), 'the disposal is the reverse of this order').toEqual(MODULE_DISPOSAL.map(handle => handle.name));
});

it('relaunches the resolved profile with development entry arguments', () => {
  expect(relaunchArgs(['/app/main.js'], 'work'), 'relaunch selects the current profile explicitly').toEqual(['/app/main.js', '--profile=work']);
  expect(relaunchArgs([], 'personal'), 'packaged app needs only its profile').toEqual(['--profile=personal']);
});
