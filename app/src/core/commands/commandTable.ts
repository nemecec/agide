import type { z } from 'zod';
import type { CommandRegistry } from './CommandRegistry';
import { notBuilt } from './notBuilt';
import type { CommandContext, ToolSet, UiBinding } from './types';

/**
 * A table of commands for a contracts step (0044 section 5): the schemas, the bindings and the descriptions are the
 * contract; the handlers are the builders' and answer `not_built` until they fill them. The table is typed, so a
 * handler gets the parsed input of its command and a missing handler does not compile.
 */
export interface CommandSpec<I extends z.ZodType = z.ZodType> {
  readonly title: string;
  readonly description: string;
  readonly input: I;
  readonly ui: UiBinding;
  readonly mcp: boolean;
  readonly mcpExempt?: string;
  readonly toolSets?: readonly ToolSet[];
}

export type CommandTable = Readonly<Record<string, CommandSpec>>;

export type TableHandlers<T extends CommandTable> = {
  readonly [K in keyof T & string]: (input: z.output<T[K]['input']>, ctx: CommandContext) => unknown;
};

/** The handlers of a table before its builder fills them. */
export function notBuiltHandlers<T extends CommandTable>(table: T): TableHandlers<T> {
  const handlers: Record<string, () => never> = {};
  for (const id of Object.keys(table)) handlers[id] = () => notBuilt(id);
  return handlers as unknown as TableHandlers<T>;
}

/** Registers every command of the table; returns the function that unregisters them. */
export function registerTable<T extends CommandTable>(registry: CommandRegistry, table: T, handlers: TableHandlers<T>): () => void {
  const off: (() => void)[] = [];
  try {
    for (const [id, spec] of Object.entries(table)) {
      off.push(registry.register({
        id,
        title: spec.title,
        description: spec.description,
        input: spec.input,
        ui: spec.ui,
        mcp: spec.mcp,
        ...(spec.mcpExempt === undefined ? {} : { mcpExempt: spec.mcpExempt }),
        ...(spec.toolSets === undefined ? {} : { toolSets: spec.toolSets }),
        run: (input: unknown, ctx: CommandContext) => (handlers as unknown as Record<string, (input: unknown, ctx: CommandContext) => unknown>)[id]?.(input, ctx),
      }));
    }
  } catch (error) {
    off.forEach((unregister) => unregister());
    throw error;
  }
  return () => off.forEach((unregister) => unregister());
}
