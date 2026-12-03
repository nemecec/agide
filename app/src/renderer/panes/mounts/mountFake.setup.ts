import type { Mount, MountEntry } from '../../../core/mounts/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';

/**
 * `window.api` for the mount panes: one mount with directories and files, and the answers of the mount commands that a view sends. The
 * path guard and the watcher are the service's work and tested in `core/mounts`. Test support only.
 */
export interface MountServer {
  fake: FakeApi;
  mount: Mount;
  /** Directory listings by path (the root is ''). */
  dirs: Record<string, MountEntry[]>;
  /** File texts by path. A path in `refused` answers with its reason instead. */
  files: Record<string, string>;
  refused: Record<string, string>;
  truncated: boolean;
  /** The next write answers a conflict, as a file that changed on disk would. */
  writeConflict: boolean;
  /** Another program changes a file; the view is told through `mount.file_changed`. */
  changeFile(path: string, text: string): void;
  calls(id: string): unknown[];
}

export const entry = (name: string, patch: Partial<MountEntry> = {}, parent = ''): MountEntry => ({
  name,
  path: parent === '' ? name : `${parent}/${name}`,
  type: 'file',
  hidden: false,
  ...patch,
});

export function makeMount(patch: { [K in keyof Mount]?: Mount[K] | undefined } = {}): Mount {
  const base: Mount = {
    id: 'm1',
    nodeId: 'leaf-m1',
    title: 'vault',
    givenPath: '/vault',
    realPath: '/vault',
    kind: 'directory',
    mode: 'read',
    agentAccess: 'off',
    showHidden: false,
    state: 'ok',
    entryCount: 3,
    watchTier: 'live',
  };
  const merged: Record<string, unknown> = { ...base };
  // A key that the patch names with `undefined` leaves the field out, as a mount before its first walk has no count.
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged as unknown as Mount;
}

const sha = (text: string): string => {
  let hash = 2166136261;
  let out = '';
  for (let round = 0; out.length < 64; round += 1) {
    for (const char of `${String(round)}:${text}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    out += hash.toString(16).padStart(8, '0');
  }
  return out;
};

export function installMountServer(initial: { readonly mount?: { [K in keyof Mount]?: Mount[K] | undefined }; readonly dirs?: Record<string, MountEntry[]>; readonly files?: Record<string, string>; readonly responders?: Record<string, unknown> } = {}): MountServer {
  const server: MountServer = {
    fake: undefined as never,
    mount: makeMount(initial.mount),
    dirs: initial.dirs ?? { '': [] },
    files: initial.files ?? {},
    refused: {},
    truncated: false,
    writeConflict: false,
    changeFile(path, text) {
      server.files[path] = text;
      server.fake.emit({ type: 'mount.file_changed', mountId: server.mount.id, path });
    },
    calls: (id) => server.fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input),
  };
  const failure = (code: string, message: string, reason?: string) => ({ ok: false, error: { code, message, ...(reason === undefined ? {} : { details: { reason } }) } });
  server.fake = installFakeApi({
    mount_get: () => server.mount,
    mount_list_dir: (input: unknown) => {
      const { path } = input as { path: string };
      const entries = server.dirs[path];
      return entries === undefined ? failure('failed', 'no such directory') : { entries, truncated: server.truncated };
    },
    mount_read: (input: unknown) => {
      const { path } = input as { path: string };
      const reason = server.refused[path];
      if (reason !== undefined) return failure('refused', `refused: ${reason}`, reason);
      const text = server.files[path];
      return text === undefined ? failure('refused', 'missing', 'missing') : { path, sha256: sha(text), totalChars: text.length, truncated: false, text };
    },
    mount_write_file: (input: unknown) => {
      const { path, text, expectedSha256 } = input as { path: string; text: string; expectedSha256: string };
      if (server.mount.mode !== 'read_write') return failure('refused', 'the mount is read-only', 'read_only');
      if (server.writeConflict || expectedSha256 !== sha(server.files[path] ?? '')) {
        server.writeConflict = false;
        return failure('refused', 'the file changed since it was read', 'changed');
      }
      server.files[path] = text;
      return { sha256: sha(text) };
    },
    ...initial.responders,
  });
  return server;
}
