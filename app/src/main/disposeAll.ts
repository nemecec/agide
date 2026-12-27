export interface DisposalHandle {
  readonly name?: string;
  readonly timeoutMs?: number;
  readonly dispose?: () => void | Promise<void>;
}

/** Dispose in reverse dependency order. */
export async function disposeAll(handles: readonly DisposalHandle[]): Promise<void> {
  const errors: unknown[] = [];
  for (const handle of [...handles].reverse()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => handle.dispose?.()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`disposal deadline reached: ${handle.name ?? 'unnamed handle'}`)), handle.timeoutMs ?? 5_000);
        }),
      ]);
    } catch (error) { errors.push(error); }
    finally { clearTimeout(timer); }
  }
  if (errors.length) throw new AggregateError(errors, 'module disposal failed');
}

export const MODULE_DISPOSAL = [
  { name: 'profile', timeoutMs: 5_000 },
  { name: 'tree', timeoutMs: 5_000 },
  { name: 'mcp', timeoutMs: 5_000 },
  { name: 'hooks', timeoutMs: 5_000 },
  { name: 'permissions', timeoutMs: 5_000 },
  { name: 'session references', timeoutMs: 5_000 },
  { name: 'sessions', timeoutMs: 20_000 },
  { name: 'layout', timeoutMs: 5_000 },
  { name: 'theme', timeoutMs: 5_000 },
  { name: 'inbox', timeoutMs: 5_000 },
  { name: 'ask', timeoutMs: 5_000 },
  { name: 'access', timeoutMs: 5_000 },
  { name: 'browser', timeoutMs: 5_000 },
  { name: 'extensions', timeoutMs: 5_000 },
  { name: 'agents', timeoutMs: 5_000 },
  { name: 'tasks', timeoutMs: 5_000 },
  { name: 'swarm', timeoutMs: 120_000 },
  { name: 'coord', timeoutMs: 5_000 },
  { name: 'review', timeoutMs: 120_000 },
  { name: 'notes', timeoutMs: 5_000 },
  { name: 'mounts', timeoutMs: 5_000 },
  { name: 'files', timeoutMs: 5_000 },
  { name: 'setup', timeoutMs: 5_000 },
  { name: 'assistant', timeoutMs: 5_000 },
  { name: 'proposals', timeoutMs: 5_000 },
  { name: 'readers', timeoutMs: 5_000 },
  // Above the time that the janitor gives a cleanup at quit.
  { name: 'janitor', timeoutMs: 10_000 },
  { name: 'quickbar', timeoutMs: 5_000 },
  { name: 'imports', timeoutMs: 5_000 },
  { name: 'editor commands', timeoutMs: 5_000 },
] as const;

export type ModuleName = typeof MODULE_DISPOSAL[number]['name'];
export const MODULE_DISPOSAL_DEADLINE_MS = MODULE_DISPOSAL.reduce((sum, handle) => sum + handle.timeoutMs, 0) + 10_000;
export const QUIT_DEADLINE_MS = MODULE_DISPOSAL_DEADLINE_MS + 30_000;
