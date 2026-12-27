import { describe, expect, it, vi } from 'vitest';
import { hostRunners } from './runners';
import { SetupRig } from './setupRig';
const execFile = vi.hoisted(() => vi.fn());
vi.mock('../isolation/hostTools', () => ({ hostTools: () => ({ execFile }) }));
describe('unavailable login checks', () => {
  it.each(['ENOENT', 127, 126])('treats exit %s as unavailable', async (code) => {
    execFile.mockImplementation((_binary, _args, _options, callback) => callback({ code }, ''));
    const result = await hostRunners(() => '/missing/claude').claude({});
    expect(result.ok).toBeUndefined();
    expect(result.detail).toContain('could not');
  });
  it('keeps the previous login result when a check has no exit code', async () => {
    const rig = new SetupRig({ login: { ok: true } });
    const service = await rig.start();
    rig.inbox.purgeDone('2099-01-01T00:00:00.000Z');
    expect(rig.items().filter((item) => item.state === 'done')).toEqual([]);
    rig.login = { detail: 'The tool could not complete its check.' };
    const status = await service.check(['login']);
    expect(status.steps.find((step) => step.id === 'login')).toMatchObject({ state: 'done', detail: 'The tool could not complete its check.' });
    service.dispose();
  });
});

it('keeps an unavailable GitHub check separate from signed out', async () => {
  execFile.mockImplementation((_binary, _args, _options, callback) => callback({ code: 'ETIMEDOUT' }, ''));
  const result = await hostRunners(() => '/unused').gh({});
  expect(result.ok).toBeUndefined();
  expect(result.detail).toContain('could not complete');
});
it.each([{ code: 126 }, { code: 127 }, { code: 1, killed: true }, { code: 1, signal: 'SIGTERM' }])('keeps an unavailable GitHub result without a verdict: %o', async (error) => {
  execFile.mockImplementation((_binary, _args, _options, callback) => callback(error, ''));
  expect((await hostRunners(() => 'claude').gh({})).ok).toBeUndefined();
});
