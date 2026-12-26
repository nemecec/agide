/** What `foreignIds.test.ts` puts in the place of `randomUUID` and `node-pty`. It imports nothing, so a module mock can load it. */

/** The prefix of the ids of things that belong to neither folder. */
export const NEUTRAL = 'd0d0d0d0';

/** The prefix of the ids that `randomUUID` gives out at the moment. */
export const ids = { prefix: NEUTRAL, next: 0 };

export const nextId = (): string => `${ids.prefix}-0000-4000-8000-${String(++ids.next).padStart(12, '0')}`;

/** What a tool did outside the database: keys typed into a terminal and calls on a browser page. */
export const effects: { readonly subject: string; readonly what: string }[] = [];

const exits: (() => void)[] = [];

/** A terminal without a process, which ends with `endTerminals`. Its arguments hold the id of the session. */
export const spawn = (_file: string, args: readonly string[]): object => {
  const subject = args.join(' ');
  return {
    pid: 0,
    onData: () => undefined,
    onExit: (listener: (event: { exitCode: number }) => void) => void exits.push(() => listener({ exitCode: 0 })),
    write: (data: string) => effects.push({ subject, what: `typed ${data}` }),
    resize: () => undefined,
    kill: () => undefined,
  };
};

export const endTerminals = (): void => exits.splice(0).forEach((exit) => exit());
