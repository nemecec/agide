export type LeaveAction = 'close' | 'quit' | 'reload' | 'forceReload';

/** A bounded question shared by close, quit and reload. A quit supersedes another pending action. */
export function createLeaveGuard(read: () => Promise<string[]>, confirm: (texts: string[] | undefined) => Promise<boolean>, leave: (action: LeaveAction) => void) {
  let pending: Promise<void> | undefined;
  let requested: LeaveAction;
  return (action: LeaveAction): Promise<void> => {
    if (!pending || action === 'quit') requested = action;
    if (pending) return pending;
    pending = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const texts = await Promise.race([
        Promise.resolve().then(read).catch(() => undefined),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1500); }),
      ]);
      clearTimeout(timer);
      if (texts?.length === 0 || await confirm(texts)) leave(requested);
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
