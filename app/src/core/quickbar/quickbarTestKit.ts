import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { askInput } from '../assistant/schemas';
import { CommandRegistry } from '../commands/CommandRegistry';
import { noteCreateInput } from '../notes/schemas';
import { STEP_IDS } from '../setup/types';
import type { SummaryCall, SummaryProcess } from '../summary/summaryProcess';
import { SWARM_COMMAND_INPUTS } from '../swarm/commands';
import { taskStartInputSchema } from '../tasks/types';
import type { QuickbarFacts } from './allowList';
import { QuickbarOpener } from './commands';

/** Test support of the quick bar: a window with a tree, tabs and a registry of stand-in commands, and a fake CLI. */

export interface KitNode {
  readonly id: string;
  readonly kind: 'folder' | 'leaf';
  readonly title: string;
  readonly parentId: string | null;
  readonly surfaceType?: string;
}

/** The inputs the registry commands of the allow-list take, and some commands outside it. */
export function standInRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  const add = (id: string, title: string, input: z.ZodType): void => {
    registry.register({ id, title, description: `The ${title} command.`, input, ui: {}, mcp: false, run: () => ({}) });
  };
  add('assistant_ask', 'Ask the assistant', askInput);
  add('task_start', 'Start a task', taskStartInputSchema);
  add('session_create', 'New Claude session', z.object({ folderId: z.string().min(1), cwd: z.string().min(1).optional(), title: z.string().trim().min(1).optional() }));
  add('swarm_start', 'Start a swarm', SWARM_COMMAND_INPUTS.swarm_start);
  add('setup_open', 'Profile setup', z.strictObject({ step: z.enum(STEP_IDS).optional() }));
  add('layout_switch', 'Switch layout', z.strictObject({ layoutId: z.string().min(1) }));
  add('ui_create_folder', 'New folder', z.strictObject({ title: z.string().min(1), parentId: z.string().min(1).optional(), index: z.number().int().min(0).optional() }));
  add('note_create', 'New note', noteCreateInput);
  add('ui_open_to_side', 'Open to the side', z.strictObject({ nodeId: z.string().min(1) }));
  add('ui_remove_node', 'Remove', z.strictObject({ nodeId: z.string().min(1) }));
  add('task_delete', 'Delete a task', z.strictObject({ taskId: z.string().min(1) }));
  add('session_summarize', 'Summarize the session', z.strictObject({ sessionId: z.string().min(1) }));
  return registry;
}

/** A window of the app as the bar sees it. Tests set the tree, the current node and the tabs. */
export class QuickbarWorld {
  readonly nodes = new Map<string, KitNode>();
  readonly tabs = new Map<string, string>();
  readonly opener = new QuickbarOpener();
  readonly registry = standInRegistry();
  readonly tabReads: string[] = [];
  current: string | undefined;
  layouts: { id: string; title: string }[] = [
    { id: 'default', title: 'Default' },
    { id: 'pair', title: 'Pair' },
  ];

  node(node: KitNode): KitNode {
    this.nodes.set(node.id, node);
    return node;
  }

  readonly facts: QuickbarFacts = {
    currentNode: async () => (this.current === undefined ? undefined : this.nodes.get(this.current)),
    nodeTitle: (id) => this.nodes.get(id)?.title,
    tabUrl: async (leafId) => {
      this.tabReads.push(leafId);
      return this.tabs.get(leafId);
    },
    openerLeafId: () => this.opener.get(),
    layouts: () => this.layouts,
    profileName: () => 'Work',
    setupStepTitle: (step) => (step === 'login' ? 'Sign in to Claude' : undefined),
    command: (id) => this.registry.get(id),
    commands: () => this.registry.list().map((command) => ({ id: command.id, title: command.title })),
  };
}

/** The JSON envelope of a successful print run. */
export const envelope = (result: string): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result });

/** A model answer as the bar expects it. */
export const modelAnswer = (command: string | null, input: Record<string, unknown> | null = null, reason = 'It fits.'): string => JSON.stringify({ command, input, reason });

export interface FakeCli {
  readonly calls: SummaryCall[];
  readonly prompts: string[];
  readonly run: SummaryProcess;
}

/** A fake CLI that reads the prompt file and answers from the given function, a recorded envelope by default. */
export function fakeCli(answer: (prompt: string, call: SummaryCall) => Promise<string> | string): FakeCli {
  const calls: SummaryCall[] = [];
  const prompts: string[] = [];
  return {
    calls,
    prompts,
    run: async (call) => {
      calls.push(call);
      const prompt = readFileSync(call.inputFile, 'utf8');
      prompts.push(prompt);
      return answer(prompt, call);
    },
  };
}

/** A token of the GitHub form, made at run time from a hash, so no fixture holds a secret-shaped literal. */
export const derivedGithubToken = (): string => `ghp_${createHash('sha256').update('quickbar fixture').digest('hex').slice(0, 36)}`;
