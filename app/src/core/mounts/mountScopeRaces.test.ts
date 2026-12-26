import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import type { AgentCaller } from '../notes/types';
import { openStore } from '../store/Store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import type { TreeService } from '../tree/types';
import { InMemoryMountFs } from './InMemoryMountFs';
import { InMemoryMountService } from './InMemoryMountService';
import { SqliteMountService } from './SqliteMountService';
import { MountError, type Mount, type MountService } from './types';

/**
 * What an agent meets when the user moves, removes, closes, re-links or protects a mount while a call of the agent is between two
 * file system calls. Both services run on the file system in memory, which runs one step of the user after its first answer.
 */

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

class SteppedFs extends InMemoryMountFs {
  commitStep: (() => unknown) | undefined;
  afterCommit: (() => unknown) | undefined;
  device = 1;
  override async identity(path: string) {
    const identity = await super.identity(path);
    return identity === undefined ? undefined : { ...identity, device: this.device };
  }
  override async writeText(...args: Parameters<InMemoryMountFs['writeText']>): ReturnType<InMemoryMountFs['writeText']> {
    await this.commitStep?.();
    const result = await super.writeText(...args);
    await this.afterCommit?.();
    return result;
  }
  private step: (() => unknown) | undefined;

  /** Runs `step` once, after the next read or listing has its answer and before the service gets it. */
  during(step: () => unknown): void {
    this.step = step;
  }

  private async answer<T>(work: Promise<T>): Promise<T> {
    const result = await work;
    const step = this.step;
    this.step = undefined;
    await step?.();
    return result;
  }

  override readText(...args: Parameters<InMemoryMountFs['readText']>): ReturnType<InMemoryMountFs['readText']> {
    return this.answer(super.readText(...args));
  }

  override list(...args: Parameters<InMemoryMountFs['list']>): ReturnType<InMemoryMountFs['list']> {
    return this.answer(super.list(...args));
  }
}

interface Rig {
  readonly tree: TreeService;
  readonly fs: SteppedFs;
  readonly service: MountService;
  close(): void;
}

const layout = () => ({ home: '/home', protectedPaths: [], fileNoteDirs: [] });
const settings = () => DEFAULT_NOTES_SETTINGS.mounts;

const SERVICES: readonly (readonly [string, () => Rig])[] = [
  [
    'InMemoryMountService',
    () => {
      const tree = new InMemoryTreeService();
      const fs = new SteppedFs();
      return { tree, fs, service: new InMemoryMountService({ tree, fs, settings, layout }), close: () => undefined };
    },
  ],
  [
    'SqliteMountService',
    () => {
      const db = openStore(':memory:');
      const tree = new SqliteTreeService(db);
      const fs = new SteppedFs();
      return { tree, fs, service: new SqliteMountService({ db, tree, fs, settings, layout }), close: () => db.close() };
    },
  ],
];

describe.each(SERVICES)('%s: the user changes a mount while a call of an agent runs', (_name, build) => {
  let rig: Rig;
  let agent: AgentCaller;
  let otherFolderId: string;
  let mount: Mount;

  beforeEach(async () => {
    rig = build();
    const folderId = rig.tree.createFolder({ titleSource: 'user', title: 'Home' }).id;
    otherFolderId = rig.tree.createFolder({ titleSource: 'user', title: 'Other' }).id;
    agent = { kind: 'agent', sessionId: 's1', folderId };
    rig.tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folderId, surfaceType: 'claude-session', surfaceId: 's1' });
    rig.fs.file('/vault/a.md', 'alpha');
    rig.fs.file('/elsewhere/a.md', 'alpha');
    mount = await rig.service.create({ parentId: folderId, path: '/vault' });
    rig.service.setAgentAccess(mount.id, 'read');
    rig.service.setMode(mount.id, 'read_write');
  });
  afterEach(() => {
    rig.service.dispose();
    rig.close();
  });

  const codeOf = async (work: Promise<unknown>): Promise<string> => {
    try {
      return `answered ${JSON.stringify(await work)}`;
    } catch (error) {
      if (error instanceof MountError) return error.code === 'refused' ? `refused:${error.reason ?? ''}` : error.code;
      throw error;
    }
  };
  const moveOut = (): unknown => rig.tree.move(mount.nodeId, { parentId: otherFolderId });
  const remove = (): unknown => rig.tree.remove(mount.nodeId);
  const read = (viaRequest = false) => codeOf(rig.service.readFile(mount.id, 'a.md', {}, agent, { viaRequest }));
  const list = (viaRequest = false) => codeOf(rig.service.listDir(mount.id, '', agent, { viaRequest }));
  const write = (path: string, expected: string | null, options?: { viaGrant?: boolean; viaRequest?: boolean }) => codeOf(rig.service.writeForAgent(mount.id, path, 'by the agent', expected, agent, options));

  it.each([
    ['moved to another folder', moveOut, 'out_of_scope'],
    ['removed', remove, 'not_found'],
    ['closed to agents', () => rig.service.setAgentAccess(mount.id, 'off'), 'access_needed'],
  ] as const)('keeps the text and the names of a mount that is %s while it is read', async (_change, change, code) => {
    rig.fs.during(change);
    expect(await read(), 'the read ends without the text').toBe(code);
  });

  it.each([
    ['moved to another folder', moveOut, 'out_of_scope'],
    ['removed', remove, 'not_found'],
    ['closed to agents', () => rig.service.setAgentAccess(mount.id, 'off'), 'access_needed'],
  ] as const)('keeps the names of a mount that is %s while it is listed', async (_change, change, code) => {
    rig.fs.during(change);
    expect(await list(), 'the listing ends without the names').toBe(code);
  });

  it('holds a call that the user allowed to the folder as well, for a read, a listing and a refusal of the file system', async () => {
    rig.service.setAgentAccess(mount.id, 'off');
    rig.fs.during(moveOut);
    expect(await read(true), 'an allowed read').toBe('out_of_scope');
    rig.tree.move(mount.nodeId, { parentId: agent.folderId });
    rig.fs.during(moveOut);
    expect(await list(true), 'an allowed listing').toBe('out_of_scope');
    rig.tree.move(mount.nodeId, { parentId: agent.folderId });
    rig.fs.during(moveOut);
    expect(await codeOf(rig.service.readFile(mount.id, 'nothing.md', {}, agent, { viaRequest: true })), 'a path where nothing is').toBe('out_of_scope');
  });

  it('answers the user all the same, who sees every folder', async () => {
    rig.fs.during(moveOut);
    expect((await rig.service.readFile(mount.id, 'a.md', {}, { kind: 'ui' })).text, 'the text for the user').toBe('alpha');
  });

  it.each([
    ['moved to another folder', moveOut, 'out_of_scope'],
    ['removed', remove, 'not_found'],
    ['re-linked to another directory', () => rig.service.relink(mount.id, '/elsewhere'), 'refused:changed'],
  ] as const)('writes nothing into a mount that is %s after the target was checked', async (_change, change, code) => {
    rig.fs.during(change);
    expect(await write('a.md', sha('alpha')), 'the write of a file').toBe(code);
    expect([rig.fs.read('/vault/a.md'), rig.fs.read('/elsewhere/a.md')], 'both files are unchanged').toEqual(['alpha', 'alpha']);
  });

  it('creates no file in the directory a mount is re-linked to after the target was checked', async () => {
    rig.fs.during(() => rig.service.relink(mount.id, '/elsewhere'));
    expect(await write('new.md', null), 'the write of a new file').toBe('refused:changed');
    expect([rig.fs.read('/vault/new.md'), rig.fs.read('/elsewhere/new.md')], 'no file in either directory').toEqual([undefined, undefined]);
  });

  it('writes nothing under a session grant when the mount turns read-only after the target was checked, nor in a mount that is read-only already', async () => {
    rig.fs.during(() => rig.service.setMode(mount.id, 'read'));
    expect(await write('a.md', sha('alpha'), { viaGrant: true }), 'the mount turned read-only').toBe('refused:read_only');
    expect(await write('a.md', sha('alpha'), { viaGrant: true }), 'the mount is read-only').toBe('refused:read_only');
    expect(rig.fs.read('/vault/a.md'), 'the file is unchanged').toBe('alpha');
    expect(await write('a.md', sha('alpha')), 'a write that the user allowed on a card needs no switch').toContain('answered');
  });

  it.each(['move', 'remove', 'mode', 'root', 'inode', 'device', 'hidden', 'state'] as const)('refuses a write when %s changes at replacement', async (change) => {
    if (change === 'hidden') rig.service.setShowHidden(mount.id, true);
    rig.fs.commitStep = async () => {
      if (change === 'move') return moveOut();
      if (change === 'remove') return remove();
      if (change === 'mode') return rig.service.setMode(mount.id, 'read');
      if (change === 'root') return rig.service.relink(mount.id, '/elsewhere');
      if (change === 'inode') { rig.fs.dir('/vault'); return rig.service.relink(mount.id, '/vault'); }
      if (change === 'device') { rig.fs.device = 2; return rig.service.relink(mount.id, '/vault'); }
      if (change === 'hidden') return rig.service.setShowHidden(mount.id, false);
      rig.fs.remove('/vault');
      await rig.service.checkRoot(mount.id);
      rig.fs.file('/vault/a.md', 'alpha');
    };
    expect(await write('a.md', sha('alpha'), { viaGrant: true })).toBe(({ move: 'out_of_scope', remove: 'not_found', mode: 'refused:read_only', state: 'failed', root: 'refused:changed', inode: 'refused:changed', device: 'refused:changed', hidden: 'refused:changed' })[change]);
    if (change !== 'state') expect(rig.fs.read('/vault/a.md')).toBe('alpha');
    expect(rig.fs.read('/elsewhere/a.md')).toBe('alpha');
  });
  it.each(['read', 'list', 'write'] as const)('refuses a %s across a same-path re-link', async (operation) => {
    const relink = () => rig.service.relink(mount.id, '/vault');
    if (operation === 'write') rig.fs.commitStep = relink;
    else rig.fs.during(relink);
    expect(await (operation === 'read' ? read() : operation === 'list' ? list() : write('a.md', sha('alpha')))).toBe('refused:changed');
    expect(rig.fs.read('/vault/a.md')).toBe('alpha');
  });

  it('confirms the broker grant again at replacement', async () => {
    let allowed = true;
    rig.fs.commitStep = () => { allowed = false; };
    await expect(rig.service.writeForAgent(mount.id, 'a.md', 'changed', sha('alpha'), agent, {
      viaGrant: true,
      confirm: () => { if (!allowed) throw new MountError('refused', 'grant revoked', 'read_only'); },
    })).rejects.toMatchObject({ code: 'refused', reason: 'read_only' });
    expect(rig.fs.read('/vault/a.md')).toBe('alpha');
  });

  it('allows enabling hidden files during a read', async () => {
    rig.fs.during(() => rig.service.setShowHidden(mount.id, true));
    expect(await read()).toContain('answered');
  });

  it.each(['read', 'write'] as const)('refuses a %s after the caller moves', async (operation) => {
    const leave = () => rig.tree.move(rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === agent.sessionId)!.id, { parentId: otherFolderId });
    if (operation === 'read') rig.fs.during(leave);
    else rig.fs.commitStep = leave;
    expect(await (operation === 'read' ? read() : write('a.md', sha('alpha')))).toBe('out_of_scope');
    expect(rig.fs.read('/vault/a.md')).toBe('alpha');
  });

  it('writes for a closed session what the user allowed on its card, in the folder of the request only', async () => {
    rig.tree.remove(rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === agent.sessionId)!.id);
    expect(await write('a.md', sha('alpha')), 'a write without a card').toBe('out_of_scope');
    expect(await write('a.md', sha('alpha'), { viaGrant: true }), 'a write under a grant').toBe('out_of_scope');
    rig.fs.during(moveOut);
    expect(await write('a.md', sha('alpha'), { viaRequest: true }), 'the mount leaves the folder of the request').toBe('out_of_scope');
    expect(rig.fs.read('/vault/a.md'), 'no refused write changes the file').toBe('alpha');
    rig.tree.move(mount.nodeId, { parentId: agent.folderId });
    expect(await write('a.md', sha('alpha'), { viaRequest: true }), 'the allowed write').toContain('answered');
    expect(rig.fs.read('/vault/a.md'), 'the text of the agent').toBe('by the agent');
  });

  it.each(['another folder', 'the top level'])('refuses an allowed write once the session is dragged to %s', async (where) => {
    rig.fs.commitStep = () => { rig.tree.move(rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === agent.sessionId)!.id, { parentId: where === 'another folder' ? otherFolderId : null }); };
    expect(await write('a.md', sha('alpha'), { viaRequest: true })).toBe('out_of_scope');
    expect(rig.fs.read('/vault/a.md')).toBe('alpha');
  });

  it.each(['read', 'write'] as const)('accepts a saved single file during a %s', async (operation) => {
    mount = await rig.service.create({ parentId: agent.folderId, path: '/vault/a.md' });
    rig.service.setAgentAccess(mount.id, 'read');
    const save = async () => { rig.fs.file('/vault/a.md', 'alpha'); await rig.service.checkRoot(mount.id); };
    if (operation === 'read') rig.fs.during(save);
    else rig.fs.commitStep = save;
    expect(await (operation === 'read' ? codeOf(rig.service.readFile(mount.id, '', {}, agent)) : write('', sha('alpha')))).toContain('answered');
  });

  it('reports a committed single-file write as success when the mount is removed', async () => {
    mount = await rig.service.create({ parentId: agent.folderId, path: '/vault/a.md' });
    rig.fs.afterCommit = remove;
    expect(await write('', sha('alpha'))).toContain('answered');
    expect(rig.fs.read('/vault/a.md')).toBe('by the agent');
  });
  it.each(['read', 'list'] as const)('refuses a %s from a replaced root or hidden policy', async (operation) => {
    rig.fs.file('/vault/.hidden/a.md', 'hidden');
    rig.service.setShowHidden(mount.id, true);
    const call = () => operation === 'read' ? rig.service.readFile(mount.id, '.hidden/a.md', {}, agent) : rig.service.listDir(mount.id, '.hidden', agent);
    rig.fs.during(() => rig.service.setShowHidden(mount.id, false));
    expect(await codeOf(call())).toBe('refused:changed');
    rig.service.setShowHidden(mount.id, true);
    rig.fs.during(() => rig.service.relink(mount.id, '/elsewhere'));
    expect(await codeOf(call())).toBe('refused:changed');
  });

  it.each(['inode', 'device'] as const)('refuses read and listing after the root %s changes at the same path', async (field) => {
    const change = () => {
      if (field === 'inode') rig.fs.dir('/vault');
      else rig.fs.device += 1;
      return rig.service.relink(mount.id, '/vault');
    };
    rig.fs.during(change);
    expect(await read()).toBe('refused:changed');
    rig.fs.during(change);
    expect(await list()).toBe('refused:changed');
  });

  it.each(['read', 'list', 'write'] as const)('refuses a %s after the root moves with its inode intact', async (operation) => {
    rig.fs.during(() => {
      rig.fs.rename('/vault', '/relocated');
      return rig.service.relink(mount.id, '/relocated');
    });
    const result = operation === 'read' ? await read() : operation === 'list' ? await list() : await write('a.md', sha('alpha'));
    expect(result).toBe('refused:changed');
    expect(rig.fs.read('/relocated/a.md')).toBe('alpha');
  });

  it('names neither the leaf nor another folder in the refusal of a mount elsewhere', async () => {
    moveOut();
    const messages: string[] = [];
    for (const work of [
      () => rig.service.readFile(mount.id, 'a.md', {}, agent),
      () => rig.service.listDir(mount.id, '', agent),
      () => rig.service.writeForAgent(mount.id, 'a.md', 'x', null, agent),
    ]) {
      await work().catch((error: unknown) => void messages.push(error instanceof MountError ? error.message : `not a MountError: ${String(error)}`));
    }
    expect(messages, 'three refusals').toHaveLength(3);
    for (const message of messages) {
      expect(message, 'the message names the folder of the caller').toContain(agent.folderId);
      expect(message, 'the leaf of the mount').not.toContain(mount.nodeId);
      expect(message, 'the folder that holds the mount').not.toContain(otherFolderId);
      expect(message, 'the title of the mount').not.toContain('vault');
    }
  });
});
