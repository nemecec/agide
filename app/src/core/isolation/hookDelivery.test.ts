import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalProvider } from './LocalProvider';
import type { EnvironmentSpec, HookTarget } from './types';

let dir: string;
let spec: EnvironmentSpec;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hook-delivery-'));
  spec = {
    key: { profileId: 'default', sessionId: 's1' },
    profile: { claudeConfigDir: join(dir, 'claude'), env: { PATH: '/usr/bin:/bin' }, toolFiles: [] },
    workspace: { mode: 'bind', hostPath: dir },
    network: { mode: 'unrestricted' },
    appEndpoint: { port: 4567 },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const target = (routing: object = {}): HookTarget => ({ inboxHostDir: join(dir, 'inbox'), httpPath: '/hooks/s1', token: 'token-of-the-grant', ...routing });

describe('the hook delivery of a host environment', () => {
  it('posts to the app listener with the grant token and keeps the hook directory for the command hooks under http', async () => {
    const environment = await new LocalProvider({ sessionFilesDir: join(dir, 'sessions'), claudeBinary: '/bin/sh' }).prepare(spec);
    expect(environment.hookDelivery('s1', target({ transport: 'http', loopbackInSandbox: true })), 'http with the loopback entry').toEqual({
      kind: 'http',
      url: 'http://127.0.0.1:4567/hooks/s1',
      token: 'token-of-the-grant',
      dir: join(dir, 'inbox'),
      loopbackInSandbox: true,
    });
    expect(environment.hookDelivery('s1', target({ transport: 'http', loopbackInSandbox: false })), 'http without the loopback entry').toMatchObject({ kind: 'http', loopbackInSandbox: false });
  });

  it('uses the hook directory when the routing says inbox-dir or names no transport', async () => {
    const environment = await new LocalProvider({ sessionFilesDir: join(dir, 'sessions'), claudeBinary: '/bin/sh' }).prepare(spec);
    expect(environment.hookDelivery('s1', target({ transport: 'inbox-dir', loopbackInSandbox: false })), 'inbox-dir routing').toEqual({ kind: 'inbox-dir', dir: join(dir, 'inbox') });
    expect(environment.hookDelivery('s1', target()), 'a target without routing').toEqual({ kind: 'inbox-dir', dir: join(dir, 'inbox') });
  });
});
