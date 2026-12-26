import type { z } from 'zod';
import { validationMessage } from './validationMessage';
import { CommandError, inToolSet, type Caller, type Command, type CommandDescriptor, type CommandResult } from './types';

const COMMAND_ID = /^[a-z]+(_[a-z0-9]+)+$/;

/** Runs a command of the tool set `assistant` for the assistant. `input` is the input after the schema; `run` runs the command. */
type AssistantCalls = (commandId: string, input: unknown, caller: Extract<Caller, { kind: 'mcp' }>, run: () => Promise<unknown>) => Promise<unknown>;

export class CommandRegistry {
  private readonly commands = new Map<string, Command>();
  private assistantCalls: AssistantCalls | undefined;

  /** Throws when the id is taken or does not follow `<area>_<verb>`. Returns a function that unregisters. */
  register<I extends z.ZodType, O>(command: Command<I, O>): () => void {
    if (!COMMAND_ID.test(command.id)) throw new Error(`command id ${command.id} does not follow <area>_<verb>`);
    if (this.commands.has(command.id)) throw new Error(`command ${command.id} is already registered`);
    this.commands.set(command.id, command as unknown as Command);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      this.commands.delete(command.id);
    };
  }

  get(id: string): Command | undefined {
    return this.commands.get(id);
  }

  list(filter: { mcp?: boolean } = {}): Command[] {
    return [...this.commands.values()].filter((c) => filter.mcp === undefined || c.mcp === filter.mcp);
  }

  describe(): CommandDescriptor[] {
    return this.list().map(({ id, title, description, ui, mcp }) => ({ id, title, description, ui, mcp }));
  }

  /**
   * The assistant module sets the wrapper in its start: it decides what the assistant reads of an error (0054 section 3.12).
   * Without a wrapper every command runs as for the other callers; a second call replaces the wrapper.
   */
  setAssistantCalls(wrap: AssistantCalls): void {
    this.assistantCalls = wrap;
  }

  /**
   * Validates the input and runs the command. An MCP caller can invoke only commands with `mcp: true`.
   * `rawInput`, `signal` and `toolUseId` reach the command in its `CommandContext`. Never throws: errors come back as `{ ok: false }`.
   * A call by the assistant of a command that names its tool set goes through the wrapper of `setAssistantCalls`.
   */
  async invoke(id: string, rawInput: unknown, caller: Caller, signal?: AbortSignal, toolUseId?: string): Promise<CommandResult> {
    const command = this.commands.get(id);
    if (!command || (caller.kind === 'mcp' && !command.mcp)) {
      return failure(new CommandError('not_found', `no command ${id}`));
    }
    const parsed = command.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      return failure(new CommandError('invalid_input', validationMessage(command, parsed.error.issues), parsed.error.issues));
    }
    try {
      const run = async (): Promise<unknown> => command.run(parsed.data, { caller, rawInput, ...(signal === undefined ? {} : { signal }), ...(toolUseId === undefined ? {} : { toolUseId }) });
      if (this.assistantCalls !== undefined && caller.kind === 'mcp' && caller.toolSet === 'assistant' && inToolSet(command, 'assistant')) {
        return { ok: true, value: await this.assistantCalls(id, parsed.data, caller, run) };
      }
      return { ok: true, value: await run() };
    } catch (error) {
      return failure(error instanceof CommandError ? error : new CommandError('failed', messageOf(error)));
    }
  }
}

function failure(error: CommandError): CommandResult {
  return {
    ok: false,
    error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
