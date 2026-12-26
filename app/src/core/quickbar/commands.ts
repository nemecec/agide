import { z } from 'zod';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import type { QuickbarResolver } from './QuickbarResolver';
import { cancelInput, openInput, resolveInput, settingsSetInput } from './schemas';
import type { QuickbarSettingsStore } from './settingsStore';
import type { QuickbarEvent, QuickbarResolveResult, QuickbarSettings } from './types';

/**
 * The bar's commands (section 6.4). The renderer calls them through `commands:invoke`; none is an MCP tool, so an MCP caller
 * gets `not_found`. A resolver for agents would turn agent text into command choices and spend the user's subscription.
 */
export const QUICKBAR_COMMANDS = {
  quickbar_open: {
    title: 'Quick command bar',
    description: 'Opens the quick command bar of the window. leafId names the browser tab that had the keyboard.',
    input: openInput,
    ui: { accelerator: 'CmdOrCtrl+T' },
    mcp: false,
    mcpExempt: 'It changes the user\'s screen.',
  },
  quickbar_resolve: {
    title: 'Find a command for the quick bar text',
    description: 'Answers a proposal for the typed text: the local rules, and in full mode a run of Claude Haiku on the profile\'s login.',
    input: resolveInput,
    ui: {},
    mcp: false,
    mcpExempt: 'It sends the user\'s typed text to a model run on the user\'s subscription; agents call the commands themselves.',
  },
  quickbar_cancel: {
    title: 'Cancel the quick bar run',
    description: 'Stops the running model run of the quick bar; with requestId only that run.',
    input: cancelInput,
    ui: {},
    mcp: false,
    mcpExempt: 'It stops the user\'s own run.',
  },
  quickbar_settings_get: {
    title: 'Quick bar settings',
    description: 'Whether free text of the quick bar goes to Claude Haiku.',
    input: z.strictObject({}),
    ui: {},
    mcp: false,
    mcpExempt: 'The settings of the user.',
  },
  quickbar_settings_set: {
    title: 'Change the quick bar settings',
    description: 'Turns model help of the quick bar on or off for this profile.',
    input: settingsSetInput,
    ui: {},
    mcp: false,
    mcpExempt: 'Only the user decides whether typed text goes to a model.',
  },
} as const satisfies CommandTable;

export type QuickbarCommandHandlers = TableHandlers<typeof QUICKBAR_COMMANDS>;

/** The browser tab the last `quickbar_open` named; an open without one leaves none. */
export class QuickbarOpener {
  private leafId: string | undefined;

  record(leafId: string | undefined): void {
    this.leafId = leafId;
  }

  get(): string | undefined {
    return this.leafId;
  }
}

export interface QuickbarHandlerDeps {
  readonly resolver: Pick<QuickbarResolver, 'resolve' | 'cancel'>;
  readonly settings: QuickbarSettingsStore;
  readonly opener: QuickbarOpener;
  readonly emit: (event: QuickbarEvent) => void;
}

export function createQuickbarHandlers(deps: QuickbarHandlerDeps): QuickbarCommandHandlers {
  return {
    quickbar_open: (input) => {
      deps.opener.record(input.leafId);
      // The window opened its bar itself before a call without a tab; an event would open the bar again after a quick Escape.
      if (input.leafId !== undefined) deps.emit({ type: 'quickbar.open', leafId: input.leafId });
      return { opened: true };
    },
    quickbar_resolve: (input): Promise<QuickbarResolveResult> => deps.resolver.resolve(input),
    quickbar_cancel: (input) => ({ cancelled: deps.resolver.cancel(input.requestId) }),
    quickbar_settings_get: (): QuickbarSettings => deps.settings.get(),
    quickbar_settings_set: (input): QuickbarSettings => {
      const settings = deps.settings.set(input.modelHelp);
      deps.emit({ type: 'quickbar.settings_changed' });
      return settings;
    },
  };
}

/** Registers the bar's commands; returns the function that unregisters them. */
export const registerQuickbarCommands = (registry: CommandRegistry, handlers: QuickbarCommandHandlers): (() => void) => registerTable(registry, QUICKBAR_COMMANDS, handlers);
