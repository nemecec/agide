import type { ProviderCapabilities } from '../isolation/types';
import { ACTION_CLASSES, GIT_PUSH_FLOOR_RULES } from './classTable';
import type { ActionClassId, LaunchPolicy, PermissionSettings, PolicyBuilder, PolicyInput } from './types';

const GITHUB_REWRITES: readonly (readonly [string, string])[] = [
  ['url.https://github.com/.insteadOf', 'git@github.com:'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
];

/** Classes whose hard floor holds for every call, so their ask rules stay whatever milder mode the profile names. The floor of `git.push` holds only for a forced push or a deletion. */
const FLOORED_CLASSES: readonly ActionClassId[] = ['app.merge'];

/** Builds the rules, the sandbox settings, the environment and the gate file content of one launch (0028 sections 2 and 5). */
export class DefaultPolicyBuilder implements PolicyBuilder {
  build(input: PolicyInput): LaunchPolicy {
    const { settings, table, capabilities } = input;
    const ask = new Set<string>();
    const deny = new Set<string>();
    for (const row of table) {
      const mode = settings.outward?.[row.id] ?? row.defaultMode;
      if (row.id === 'web.fetch' && mode === 'deny') deny.add('WebFetch');
      if (row.id === 'git.push' && (mode === 'allow' || mode === 'notify')) GIT_PUSH_FLOOR_RULES.forEach((rule) => ask.add(rule));
      if (mode === 'deny') row.askRules.forEach((rule) => deny.add(rule));
      else if (FLOORED_CLASSES.includes(row.id) || (mode !== 'allow' && mode !== 'notify')) row.askRules.forEach((rule) => ask.add(rule));
    }
    const sandboxed = isBashSandboxed(settings, capabilities);
    const env: Record<string, string> = {};
    if (sandboxed) {
      env['GIT_CONFIG_COUNT'] = String(GITHUB_REWRITES.length);
      GITHUB_REWRITES.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
    }
    return {
      ask: [...ask],
      deny: [...deny],
      ...(sandboxed
        ? {
            sandbox: {
              enabled: true,
              allowUnsandboxedCommands: false,
              network: { allowedDomains: [...settings.network.allow], deniedDomains: [...settings.network.deny], strictAllowlist: true },
            },
          }
        : {}),
      env,
      gate: {
        schema: 1,
        sessionId: input.sessionId,
        table,
        outward: settings.outward ?? {},
        allowedHosts: [...settings.network.allow],
        deniedHosts: [...settings.network.deny],
        ...(input.ownBranch === undefined ? {} : { ownBranch: input.ownBranch }),
      },
      network: capabilities.network === 'allowlist' ? { mode: 'allowlist', allow: settings.network.allow.map((host) => ({ host })), deny: [...settings.network.deny] } : { mode: 'unrestricted' },
    };
  }
}

export const DEFAULT_TABLE = ACTION_CLASSES;

/** The launch turns on the CLI's Bash sandbox. The provider's own allowlist covers the whole process, so the Bash sandbox is for providers without one. */
export function isBashSandboxed(settings: Pick<PermissionSettings, 'network'>, capabilities: Pick<ProviderCapabilities, 'network'>): boolean {
  return settings.network.bashSandbox && capabilities.network !== 'allowlist';
}

/**
 * The `sandbox` settings with the loopback entry of the hook transport added to `network.allowedDomains` (0043 section
 * 4.1, B8), in the form the build chose (`127.0.0.1:<port>` or `127.0.0.1`). The other keys stay as they are.
 */
export function withLoopbackEntry(sandbox: Readonly<Record<string, unknown>>, entry: string): Record<string, unknown> {
  const network = typeof sandbox['network'] === 'object' && sandbox['network'] !== null ? (sandbox['network'] as Record<string, unknown>) : {};
  const allowed = Array.isArray(network['allowedDomains']) ? network['allowedDomains'].filter((host): host is string => typeof host === 'string') : [];
  return { ...sandbox, network: { ...network, allowedDomains: allowed.includes(entry) ? allowed : [...allowed, entry] } };
}
