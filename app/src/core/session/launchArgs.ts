import type { HttpHookEntry } from '../hooks/httpHookSettings';
import { withLoopbackEntry } from '../permissions/policyBuilder';
import type { PermissionMode } from './types';
import { HOOK_EVENTS, hookCommand, type HookEventName } from './hooks';
import type { SettingsFragment } from './launchContributions';

/** The CLI calls the prompting mode `manual`; the app contract calls it `default`. */
export function cliPermissionMode(mode: PermissionMode): string {
  return mode === 'default' ? 'manual' : mode;
}

export interface LaunchArgsInput {
  readonly sessionId: string;
  /** True for a reopened session: `--resume` in place of `--session-id`. */
  readonly resume: boolean;
  readonly forkFrom?: string;
  readonly permissionMode: PermissionMode;
  /** Directory the hook commands write their payload files to. */
  readonly inboxDir: string;
  /**
   * The `http` hook entries of the session (0043 section 4.1). The events they name post to the app; the other events
   * keep the command hook that writes into `inboxDir`. A contribution never replaces an `http` entry.
   */
  readonly httpHooks?: Partial<Record<HookEventName, HttpHookEntry>>;
  /** The loopback entry the CLI's Bash sandbox must allow for the hooks to reach the app, in the form the build chose. */
  readonly loopbackEntry?: string;
  /**
   * The `sandbox` of the user's own settings, when it turns the Bash sandbox on and no contribution brings a sandbox.
   * The file's list replaces the user's (w-hooks real-CLI check), so the loopback entry is added to a copy of the user's.
   */
  readonly userSandbox?: Readonly<Record<string, unknown>>;
  /** Path of the settings file as the CLI sees it. With it the settings go into that file, which the caller writes (0600); without it they are inline JSON. */
  readonly settingsPath?: string;
  /** Path of the app MCP server config file, as the CLI sees it. The file carries the bearer token, so the token never appears in the arguments. */
  readonly mcpConfigPath?: string | undefined;
  /** Absolute paths the CLI may not read or edit. Rules cover the CLI's file tools; a shell command is not covered. */
  readonly denyPaths?: readonly string[];
  /** Merged launch contributions (`mergeContributions`): hooks and rules are added to the app's own. */
  readonly settings?: SettingsFragment;
  /** Base hook events whose write-only app command a contribution replaces. */
  readonly replacesBaseHooks?: readonly HookEventName[];
  /** Arguments the integrator adds, such as the app MCP server config. */
  readonly extraArgs?: readonly string[];
  /**
   * The profile's `coord.cliCrossSession`: true keeps the CLI's own channel between sessions open. Absent or false, the session
   * refuses inbound peer messages and may not list the user's other sessions (0050 section 14, amendment 4).
   */
  readonly cliCrossSession?: boolean;
}

/**
 * What closes the CLI's own channel between sessions: a refusing session does not receive the messages other sessions send it,
 * and the listing of the user's other sessions is denied. `SendMessage` stays allowed, since a session messages its own subagents with it.
 */
export const CROSS_SESSION_INBOUND = 'refuse';
export const CROSS_SESSION_DENY_RULES: readonly string[] = ['ListAgents'];

/** Claude Code settings write an absolute path with a leading double slash. */
function denyRules(paths: readonly string[]): string[] {
  return paths.flatMap((path) => [`Read(/${path}/**)`, `Edit(/${path}/**)`]);
}

/**
 * The `--settings` JSON: the app's hooks (`http` entries for the events of `httpHooks`, the command that writes into
 * the inbox directory for the others), its deny rules for the app root, the merged contributions, the closed channel between
 * sessions unless the profile opens it, and, for a session under the CLI's Bash sandbox with the loopback switch on, the
 * loopback entry in the allowed hosts. The app's keys come after the contributions', so a contribution cannot reopen the channel.
 */
export function launchSettings(input: Pick<LaunchArgsInput, 'inboxDir' | 'denyPaths' | 'settings' | 'replacesBaseHooks' | 'httpHooks' | 'loopbackEntry' | 'userSandbox' | 'cliCrossSession'>): Record<string, unknown> {
  const { hooks: extraHooks, permissions: extraRules, ...rest } = input.settings ?? {};
  const replaced = new Set(input.replacesBaseHooks ?? []);
  const command = hookCommand(input.inboxDir);
  const hooks: Record<string, { hooks: unknown[] }[]> = {};
  for (const event of HOOK_EVENTS) {
    const http = input.httpHooks?.[event];
    if (http !== undefined) hooks[event] = [{ hooks: [http] }];
    else if (!replaced.has(event)) hooks[event] = [{ hooks: [{ type: 'command', command }] }];
  }
  for (const [event, list] of Object.entries(extraHooks ?? {})) {
    if (list && list.length > 0) hooks[event] = [...(hooks[event] ?? []), { hooks: [...list] }];
  }
  const closed = input.cliCrossSession !== true;
  const deny = [...denyRules(input.denyPaths ?? []), ...(extraRules?.deny ?? []), ...(closed ? CROSS_SESSION_DENY_RULES : [])];
  const permissions = {
    ...(deny.length === 0 ? {} : { deny }),
    ...(extraRules?.ask?.length ? { ask: [...extraRules.ask] } : {}),
    ...(extraRules?.allow?.length ? { allow: [...extraRules.allow] } : {}),
  };
  const sandboxBase = (rest['sandbox'] as Readonly<Record<string, unknown>> | undefined) ?? input.userSandbox;
  const sandbox = input.loopbackEntry === undefined || sandboxBase === undefined ? rest['sandbox'] : withLoopbackEntry(sandboxBase, input.loopbackEntry);
  return {
    ...rest,
    ...(sandbox === undefined ? {} : { sandbox }),
    hooks,
    ...(Object.keys(permissions).length === 0 ? {} : { permissions }),
    ...(closed ? { crossSessionInbound: CROSS_SESSION_INBOUND } : {}),
  };
}

/**
 * Arguments of one `claude` launch. User settings load and project settings do not, so a checkout's own
 * hooks and servers stay out. The app's hooks come in through `--settings` and never touch the user's files. A
 * session whose hook entries carry a token passes the path of its settings file, so no argument holds the token.
 */
export function buildLaunchArgs(input: LaunchArgsInput): string[] {
  return [
    ...(input.resume && input.forkFrom !== undefined
      ? ['--resume', input.forkFrom, '--fork-session', '--session-id', input.sessionId]
      : [input.resume ? '--resume' : '--session-id', input.sessionId]),
    '--permission-mode',
    cliPermissionMode(input.permissionMode),
    '--setting-sources',
    'user',
    '--settings',
    input.settingsPath ?? JSON.stringify(launchSettings(input)),
    ...(input.mcpConfigPath === undefined ? [] : ['--mcp-config', input.mcpConfigPath]),
    ...(input.extraArgs ?? []),
  ];
}
