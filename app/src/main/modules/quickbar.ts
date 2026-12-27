import type { LayoutService } from '../../core/blocks/index';
import { checkClaudeLogin, profilePaths, type ProfileService } from '../../core/profile/index';
import {
  createQuickbarHandlers,
  FileQuickbarSettingsStore,
  MemoryQuickbarSettingsStore,
  QuickbarOpener,
  QuickbarResolver,
  registerQuickbarCommands,
  type QuickbarFacts,
} from '../../core/quickbar/index';
import { resolveClaudeBinary } from '../../core/session/index';
import { specOf } from '../../core/setup/index';
import { STEP_IDS } from '../../core/setup/types';
import { summaryEnv } from '../../core/summary/summaryEnv';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

export interface QuickbarModuleDeps {
  readonly tree: TreeService;
  readonly profile: ProfileService;
  readonly layout: LayoutService;
}

/**
 * Quick command bar module (0053). It reads the window's current node through `ui_get_context` and a tab's URL through
 * `browser_tab_state`, runs the CLI of the profile's login with the environment of the summary allow list, and keeps the
 * setting in `quickbar.json` of the profile (in memory without an app root). Its commands are UI-only. It has no entry in
 * `Services`: nothing else reads it.
 */
export function init(ctx: ModuleContext, deps: QuickbarModuleDeps): ModuleHandle<QuickbarResolver> {
  const { tree, profile, layout } = deps;
  const root = ctx.profile?.root;
  const settings = root === undefined ? new MemoryQuickbarSettingsStore() : new FileQuickbarSettingsStore(profilePaths(root, profile.id).quickbar);
  const opener = new QuickbarOpener();
  const ui = { kind: 'ui' } as const;

  const env = (): Record<string, string> => {
    const location = profile.settings().claudeConfig;
    return summaryEnv(process.env, location.mode === 'directory' ? location.path : undefined);
  };

  const facts: QuickbarFacts = {
    currentNode: async () => {
      const answer = await ctx.commands.invoke('ui_get_context', {}, ui);
      const id = answer.ok ? (answer.value as { 'node.current'?: unknown })['node.current'] : undefined;
      const node = typeof id === 'string' ? tree.get(id) : undefined;
      if (node === undefined) return undefined;
      return { id: node.id, kind: node.kind, title: node.title, parentId: node.parentId, ...(node.kind === 'leaf' ? { surfaceType: node.surfaceType } : {}) };
    },
    nodeTitle: (id) => tree.get(id)?.title,
    tabUrl: async (leafId) => {
      const answer = await ctx.commands.invoke('browser_tab_state', { leafId }, ui);
      const value = answer.ok ? (answer.value as { known?: unknown; url?: unknown }) : undefined;
      return value?.known === true && typeof value.url === 'string' ? value.url : undefined;
    },
    openerLeafId: () => opener.get(),
    layouts: () => layout.list(),
    profileName: () => profile.definition().name,
    setupStepTitle: (step) => {
      const id = STEP_IDS.find((candidate) => candidate === step);
      return id === undefined ? undefined : specOf(id).title;
    },
    command: (id) => ctx.commands.get(id),
    commands: () => ctx.commands.list().map((command) => ({ id: command.id, title: command.title })),
  };

  const resolver = new QuickbarResolver({
    facts,
    settings,
    env,
    login: async () => (await checkClaudeLogin(resolveClaudeBinary(), env())).signedIn,
  });
  const unregister = registerQuickbarCommands(ctx.commands, createQuickbarHandlers({ resolver, settings, opener, emit: (event) => ctx.events.emit(event) }));

  return {
    service: resolver,
    dispose: () => {
      unregister();
      return resolver.dispose();
    },
  };
}
