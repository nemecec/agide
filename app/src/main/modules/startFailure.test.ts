import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTrees } from '../../core/fixtures/tempTrees';
import type { HttpAppMcpServer } from '../../core/mcp/index';
import { startAppModules } from '../appForTests';
import * as inboxModule from './inbox';
import * as mcpModule from './mcp';

vi.mock('./inbox', async (original) => {
  const actual = await original<typeof import('./inbox')>();
  return { ...actual, init: vi.fn(actual.init) };
});
vi.mock('./mcp', async (original) => {
  const actual = await original<typeof import('./mcp')>();
  return { ...actual, init: vi.fn(actual.init) };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'start-failure-'));
});
afterEach(() => removeTrees(dir));

it('disposes the modules that have started when the one after the sessions fails, and gives the reason to the caller', async () => {
  const failure = new Error('the inbox does not open');
  const listener = async () => (await vi.mocked(mcpModule.init).mock.results[0]!.value).service as HttpAppMcpServer;
  let listened: number | undefined;
  vi.mocked(inboxModule.init).mockImplementationOnce(async () => {
    listened = (await listener()).listeningPort;
    throw failure;
  });
  await expect(startAppModules({ dataDir: dir }), 'the disposal adds no failure of its own').rejects.toBe(failure);
  expect(listened, 'the listener of the app was open').toBeGreaterThan(0);
  expect((await listener()).listeningPort, 'and is closed').toBeUndefined();
});
