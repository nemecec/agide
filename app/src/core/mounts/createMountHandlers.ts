import type { TreeService } from '../tree/types';
import { presentCaller } from '../commands/presentCaller';
import { requireInScope } from '../commands/scope';
import { sameStoredInput } from '../access/accessKey';
import { accessPathOf, ACCESS_QUIET_DENY_TEXT, AccessError, type AccessAction, type AccessBroker, type AccessCallResult, type AccessRequestRecord, type AccessTarget } from '../access/types';
import { CommandError, type CommandContext } from '../commands/types';
import type { MountSettings } from '../notes/settings';
import type { NoteCaller } from '../notes/types';
import type { MountCommandHandlers } from './commands';
import { readResult, targetOf, writeFailure, writeResult, type MountToolDeps, type MountToolName, type StoredReadInput, type StoredWriteInput } from './mountAccess';
import { lexicalRefusal } from './pathRules';
import { MOUNT_WRITES_PER_WINDOW, MOUNT_WRITE_WINDOW_MS, MountError, type Mount, type Refusal } from './types';

export interface MountHandlerDeps extends MountToolDeps {
  readonly tree: TreeService;
  readonly access: AccessBroker;
  readonly settings: () => MountSettings;
  /** The dialog of `mount_create` and `mount_relink`, which answers a path or `undefined` when the user cancels. Absent without a desktop. */
  readonly choosePath?: () => Promise<string | undefined>;
  /** Whether Finder can be asked to show a path. */
  readonly canReveal: boolean;
  /** A mount that was just created goes under the watcher. */
  readonly watch?: (mountId: string) => void;
  readonly now?: () => number;
}

type McpCaller = Extract<CommandContext['caller'], { kind: 'mcp' }>;

const asNoteCaller = (caller: CommandContext['caller']): NoteCaller => (caller.kind === 'ui' ? { kind: 'ui' } : { kind: 'agent', sessionId: caller.sessionId, folderId: caller.folderId });

/** A failure of the service reaches the caller as a command error; a refusal of the path guard carries its reason in the details. */
function asCommandError(error: unknown): unknown {
  if (error instanceof MountError) {
    if (error.code === 'conflict') return new CommandError('failed', error.message, { reason: 'conflict' });
    return new CommandError(error.code === 'access_needed' ? 'refused' : error.code, error.message, error.reason === undefined ? undefined : { reason: error.reason });
  }
  if (error instanceof AccessError) return new CommandError(error.code === 'limit_reached' ? 'limit_reached' : error.code === 'refused' ? 'refused' : 'failed', error.message);
  return error;
}

async function guarded<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw asCommandError(error);
  }
}

const refusalError = (reason: Refusal, message: string): CommandError => new CommandError('refused', message, { reason });

const LEXICAL_MESSAGES: Readonly<Partial<Record<Refusal, string>>> = {
  absolute: 'the path must be relative to the mount',
  escapes: 'the path leaves the mount',
  hidden: 'hidden files are not shown for this mount',
};

const agentOnly = (ctx: CommandContext): McpCaller => {
  if (ctx.caller.kind !== 'mcp') throw new CommandError('refused', 'this tool is for agents; the editor saves with mount_write_file');
  return ctx.caller;
};

/**
 * The handlers of the mount commands (0044 section 4.4). The user's commands go to the service. An agent's tools check the
 * folder scope and every refusal first, then read through the mount's access setting, a session grant or an access
 * request of 0043 section 4.10, and write only after the user's decision. While a mount's access is off, and the session
 * holds no read grant for the path, only the lexical and text refusals come before the request, so a path that exists and
 * one that does not look alike. Each path of a mount has its own request, grant and quiet deny (0044 section 17). The
 * broker joins a call to the open request of its session, action, mount and path; a call for that path with another input
 * is refused while that request is open, since it would get the first call's answer. `dispose` ends the following of the broker.
 */
export function createMountHandlers(deps: MountHandlerDeps): MountCommandHandlers & { dispose(): void } {
  const { mounts, access, tree } = deps;
  const now = deps.now ?? Date.now;
  const writes = new Map<string, number[]>();
  const openRequests = new Map<string, AccessRequestRecord>();
  const openKey = (sessionId: string, action: AccessAction, target: AccessTarget): string => [sessionId, action, target.id, accessPathOf(target)].join('\u0000');
  const stopSettings = mounts.subscribe((event) => {
    if (event.type === 'mount.access_changed' && event.access === 'off') access.invalidateReads(event.mountId);
  });
  const stopFollowing = access.subscribe((record) => {
    if (record.target.kind !== 'mount') return;
    const key = openKey(record.sessionId, record.action, record.target);
    if (record.state === 'pending') openRequests.set(key, record);
    else if (openRequests.get(key)?.requestId === record.requestId) openRequests.delete(key);
  });

  /** Refuses a call whose session has an open request on the same path of the mount for another input; the same input joins it. */
  const refuseOtherOpen = (caller: McpCaller, action: AccessAction, mount: Mount, target: AccessTarget, input: Readonly<Record<string, unknown>>, tool: MountToolName): void => {
    const key = openKey(caller.sessionId, action, target);
    const held = openRequests.get(key);
    if (held === undefined) return;
    if (access.get(held.requestId)?.state !== 'pending') {
      openRequests.delete(key);
      return;
    }
    if (sameStoredInput(held.input, input)) return;
    logged(caller, mount, tool, 'error');
    const path = typeof held.input['path'] === 'string' && held.input['path'] !== '' ? held.input['path'] : 'the root';
    throw new CommandError('refused', `access request ${held.requestId} for ${path} in this mount is open; wait for its result with access_request_result`, { requestId: held.requestId });
  };

  const logged = (caller: McpCaller, mount: Mount | undefined, kind: MountToolName, outcome: 'ok' | 'error' | 'requested' | 'denied', bytes = 0): void => {
    if (mount !== undefined) deps.log({ sessionId: caller.sessionId, folderId: caller.folderId, nodeId: mount.nodeId, kind, bytes, outcome });
  };

  /** Ends the grants of the mount for every path, each by its own path, so a grant of another effect stays. */
  const revokeGrants = (mountId: string, action: 'mount.read' | 'mount.write', effect: 'allow' | 'deny' | 'any'): void => {
    for (const grant of access.grants()) {
      if (grant.action === action && grant.target.id === mountId && (effect === 'any' || grant.effect === effect)) access.revoke({ sessionId: grant.sessionId, action, targetId: mountId, path: accessPathOf(grant.target) });
    }
  };

  /** An agent's list or read: direct while the access is on, else through a session grant or a request. */
  async function agentRead<R>(
    tool: 'mount_list_dir' | 'mount_read',
    stored: Omit<StoredReadInput, 'tool' | 'folderId'>,
    ctx: CommandContext,
    caller: McpCaller,
    run: (viaRequest: boolean) => Promise<R>,
    bytes: (result: R) => number,
  ): Promise<R | AccessCallResult> {
    const mount = mounts.get(stored.mountId);
    try {
      const result = await run(false);
      requireInScope(tree, presentCaller(tree, caller), mounts.get(stored.mountId)?.nodeId ?? null, `mount ${stored.mountId}`);
      logged(caller, mount, tool, 'ok', bytes(result));
      return result;
    } catch (error) {
      if (!(error instanceof MountError) || error.code !== 'access_needed') {
        logged(caller, mount, tool, 'error');
        throw asCommandError(error);
      }
    }
    caller = presentCaller(tree, caller) as McpCaller;
    if (mount === undefined) throw new CommandError('not_found', `no mount ${stored.mountId}`);
    requireInScope(tree, caller, mounts.get(stored.mountId)?.nodeId ?? null, `mount ${stored.mountId}`);
    const target = targetOf(mount, stored.path);
    const verdict = access.check(caller.sessionId, 'mount.read', target);
    if (verdict === 'quiet_deny') {
      logged(caller, mount, tool, 'denied');
      throw new CommandError('refused', ACCESS_QUIET_DENY_TEXT);
    }
    if (verdict === 'allow') {
      const result = await guarded(() => run(true));
      requireInScope(tree, presentCaller(tree, caller), mounts.get(stored.mountId)?.nodeId ?? null, `mount ${stored.mountId}`);
      if (access.check(caller.sessionId, 'mount.read', target) !== 'allow') throw new CommandError('refused', ACCESS_QUIET_DENY_TEXT);
      logged(caller, mount, tool, 'ok', bytes(result));
      return result;
    }
    const input = { tool, ...stored, folderId: caller.folderId };
    refuseOtherOpen(caller, 'mount.read', mount, target, input, tool);
    const result = await guarded(() => access.request<R>(caller, 'mount.read', target, input, ctx.signal ?? new AbortController().signal));
    if (!(typeof result === 'object' && result !== null && 'access' in result)) requireInScope(tree, presentCaller(tree, caller), mounts.get(stored.mountId)?.nodeId ?? null, `mount ${stored.mountId}`);
    if (typeof result === 'object' && result !== null && 'access' in result && result.access === 'pending') logged(caller, mount, tool, 'requested');
    return result;
  }

  /** The number of `mount_write` calls of a session in the window; a call over the limit is refused. */
  function countWrite(sessionId: string): void {
    const cutoff = now() - MOUNT_WRITE_WINDOW_MS;
    const recent = (writes.get(sessionId) ?? []).filter((time) => time > cutoff);
    if (recent.length >= MOUNT_WRITES_PER_WINDOW) throw new CommandError('limit_reached', `at most ${String(MOUNT_WRITES_PER_WINDOW)} mount writes of a session in ${String(MOUNT_WRITE_WINDOW_MS / 60_000)} minutes`);
    recent.push(now());
    writes.set(sessionId, recent);
  }

  return {
    dispose: () => { stopFollowing(); stopSettings(); },
    mount_create: (input) =>
      guarded(async () => {
        if (deps.choosePath === undefined) throw new CommandError('failed', 'no dialog');
        const parent = tree.get(input.parentId);
        if (parent === undefined) throw new CommandError('not_found', `no folder ${input.parentId}`);
        const path = await deps.choosePath();
        if (path === undefined) return { cancelled: true };
        const mount = await mounts.create({ parentId: input.parentId, path });
        deps.watch?.(mount.id);
        return { ...mount, node: tree.get(mount.nodeId) };
      }),
    mount_get: (input) =>
      guarded(() => {
        const mount = mounts.get(input.mountId);
        if (mount === undefined) throw new CommandError('not_found', `no mount ${input.mountId}`);
        return mount;
      }),
    mount_set_mode: (input) =>
      guarded(() => {
        const mount = mounts.setMode(input.mountId, input.mode);
        if (input.mode === 'read') revokeGrants(mount.id, 'mount.write', 'any');
        return mount;
      }),
    mount_set_agent_access: (input) =>
      guarded(() => {
        const mount = mounts.setAgentAccess(input.mountId, input.access);
        if (input.access === 'off') revokeGrants(mount.id, 'mount.read', 'allow');
        return mount;
      }),
    mount_set_show_hidden: (input) => guarded(() => mounts.setShowHidden(input.mountId, input.show)),
    mount_relink: (input) =>
      guarded(async () => {
        if (deps.choosePath === undefined) throw new CommandError('failed', 'no dialog');
        if (mounts.get(input.mountId) === undefined) throw new CommandError('not_found', `no mount ${input.mountId}`);
        const path = await deps.choosePath();
        if (path === undefined) return { cancelled: true };
        return mounts.relink(input.mountId, path);
      }),
    mount_reveal: (input) =>
      guarded(() => {
        if (!deps.canReveal) throw new CommandError('failed', 'no Finder');
        mounts.reveal(input.mountId, input.path);
        return {};
      }),
    mount_write_file: (input) => guarded(() => mounts.writeFile(input.mountId, input.path, input.text, input.expectedSha256)),

    mount_list: (input, ctx) =>
      guarded(() => {
        const caller = asNoteCaller(ctx.caller);
        const listed = mounts.list({ folderId: input.folderId ?? null }, caller);
        if (caller.kind === 'ui') return { mounts: listed.map((mount) => ({ mountId: mount.id, nodeId: mount.nodeId, title: mount.title, kind: mount.kind, mode: mount.mode, access: mount.agentAccess, state: mount.state, watchTier: mount.watchTier, ...(mount.entryCount === undefined ? {} : { entryCount: mount.entryCount }) })) };
        return { mounts: listed.map((mount) => ({ mountId: mount.id, title: mount.title, kind: mount.kind, mode: mount.mode, access: mount.agentAccess })) };
      }),
    mount_list_dir: (input, ctx) => {
      const path = input.path ?? '';
      const caller = asNoteCaller(ctx.caller);
      if (caller.kind === 'ui') {
        return guarded(async () => {
          const listing = await mounts.listDir(input.mountId, path, caller);
          return { entries: listing.entries, truncated: listing.truncated };
        });
      }
      return agentRead(
        'mount_list_dir',
        { mountId: input.mountId, path },
        ctx,
        ctx.caller as McpCaller,
        async (viaRequest) => {
          const listing = await mounts.listDir(input.mountId, path, caller, { viaRequest });
          return { entries: listing.entries, truncated: listing.truncated };
        },
        () => 0,
      );
    },
    mount_read: (input, ctx) => {
      const range = { ...(input.offset === undefined ? {} : { offset: input.offset }), ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }) };
      const caller = asNoteCaller(ctx.caller);
      if (caller.kind === 'ui') return guarded(async () => readResult(input.path, await mounts.readFile(input.mountId, input.path, range, caller)));
      return agentRead(
        'mount_read',
        { mountId: input.mountId, path: input.path, ...range },
        ctx,
        ctx.caller as McpCaller,
        async (viaRequest) => readResult(input.path, await mounts.readFile(input.mountId, input.path, range, caller, { viaRequest })),
        (result) => Buffer.byteLength(String(result['text'])),
      );
    },
    mount_write: async (input, ctx) => {
      let caller = agentOnly(ctx);
      const mount = mounts.get(input.mountId);
      if (mount === undefined) throw new CommandError('not_found', `no mount ${input.mountId}`);
      if (!tree.isWithin(mount.nodeId, caller.folderId)) throw new CommandError('out_of_scope', `mount ${mount.id} is not in your folder ${caller.folderId}`);
      countWrite(caller.sessionId);
      const target = targetOf(mount, input.path);
      // An agent that may read the mount meets every refusal before a request: the path rules, the text itself, the file as it is
      // now and a hash that is stale already. Without read access only what touches no file comes first; the card and the write
      // answer the rest (the request ends denied with conflict), so the answer does not tell whether a file exists or a hash is right.
      const mayRead = mount.agentAccess === 'read' || access.check(caller.sessionId, 'mount.read', target) === 'allow';
      try {
        if (input.text.includes('\u0000')) throw refusalError('binary', 'the text is not text');
        if (Buffer.byteLength(input.text) > deps.settings().maxFileBytes) throw refusalError('too_large', 'the text is larger than the limit');
        if (mayRead) {
          const current = await guarded(() => mounts.previewWrite(input.mountId, input.path, input.text));
          caller = presentCaller(tree, caller) as McpCaller;
          requireInScope(tree, caller, mounts.get(input.mountId)?.nodeId ?? null, `mount ${input.mountId}`);
          if (current.sha256 !== input.expectedSha256) {
            throw new CommandError('failed', input.expectedSha256 === null ? 'a file exists at that path; read it and write with its sha256' : 'the file changed since you read it; read it again', { reason: 'conflict' });
          }
        } else {
          const lexical = lexicalRefusal(input.path, mount.showHidden);
          if (lexical) throw refusalError(lexical, LEXICAL_MESSAGES[lexical] ?? 'the path is refused');
        }
      } catch (error) {
        logged(caller, mount, 'mount_write', 'error');
        throw error;
      }
      if (access.check(caller.sessionId, 'mount.write', target) === 'allow') {
        if (mount.mode === 'read_write') {
          const written = await guarded(() =>
            mounts.writeForAgent(input.mountId, input.path, input.text, input.expectedSha256, asNoteCaller(caller) as NoteCaller & { kind: 'agent' }, { viaGrant: true, confirm: () => {
              if (access.check(caller.sessionId, 'mount.write', target) !== 'allow') throw new MountError('refused', 'the write grant is unavailable', 'read_only');
            } }).catch((error: unknown) => {
              throw writeFailure(deps, error);
            }),
          );
          // A finished write is logged and answered as done, also when the caller moved meanwhile: a refusal would have the agent repeat it.
          deps.log({ sessionId: caller.sessionId, folderId: caller.folderId, nodeId: mount.nodeId, kind: 'mount_write', bytes: Buffer.byteLength(input.text), outcome: 'ok' });
          return writeResult(input.path, written.sha256);
        }
        // A grant that outlived the switch to read-only is no grant.
        access.revoke({ sessionId: caller.sessionId, action: 'mount.write', targetId: mount.id });
      }
      const stored: StoredWriteInput = { tool: 'mount_write', mountId: input.mountId, path: input.path, text: input.text, expectedSha256: input.expectedSha256, folderId: caller.folderId };
      refuseOtherOpen(caller, 'mount.write', mount, target, { ...stored }, 'mount_write');
      const result = await guarded(() => access.request(caller, 'mount.write', target, { ...stored }, ctx.signal ?? new AbortController().signal));
      if (typeof result === 'object' && result !== null && 'access' in result && (result as AccessCallResult).access === 'pending') logged(caller, mount, 'mount_write', 'requested');
      return result;
    },
  };
}

