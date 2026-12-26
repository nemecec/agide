import type { LaunchContext, LaunchContribution, LaunchContributor } from '../session/launchContributions';
import { shellQuote } from '../session/hooks';
import { PermissionError, type ActionClassTable, type PermissionSettings, type PolicyBuilder } from './types';
import { qualifiesForBypass } from './modes';

export interface PermissionContributorDeps {
  readonly settings: () => PermissionSettings;
  readonly table: ActionClassTable;
  readonly builder: PolicyBuilder;
  /** The command that runs the inspector on a gate file, or undefined when no inspector script is available. */
  readonly inspectorCommand: (gateFile: string) => string | undefined;
}

/** The hook command of the inspector for an executable and a script, run as Node (`ELECTRON_RUN_AS_NODE`). */
export function inspectorCommandFor(executable: string, script: string): (gateFile: string) => string {
  return (gateFile) => `ELECTRON_RUN_AS_NODE=1 ${shellQuote(executable)} ${shellQuote(script)} ${shellQuote(gateFile)}`;
}

/**
 * Adds the ask and deny rules, the sandbox settings, the inspector hook and the gate file to every launch. Under the
 * `inbox-dir` transport the inspector writes the payload record itself, so its hook replaces the app's `PreToolUse`
 * command and the gate file names the hook directory. Under `http` (the context's `hookTransport`, 0043 section 4.1)
 * the inspector only decides: the gate file has no `inboxDir`, the app's `http` entry for `PreToolUse` stays, and the
 * app computes the record from the payload it receives.
 */
export class PermissionLaunchContributor implements LaunchContributor {
  readonly id = 'permissions';

  constructor(private readonly deps: PermissionContributorDeps) {}

  async contribute(context: LaunchContext): Promise<LaunchContribution> {
    const policy = this.deps.builder.build({
      sessionId: context.session.id,
      permissionMode: context.permissionMode,
      settings: this.deps.settings(),
      table: this.deps.table,
      capabilities: context.provider.capabilities,
    });
    const http = (context as LaunchContext & { readonly hookTransport?: string }).hookTransport === 'http';
    const gateFile = await context.writeSessionFile('gate.json', JSON.stringify(http ? policy.gate : { ...policy.gate, inboxDir: context.hookDir }));
    const command = context.provider.capabilities.inspectorHook === 'unavailable' ? undefined : this.deps.inspectorCommand(gateFile);
    if (context.permissionMode === 'bypassPermissions' && (!qualifiesForBypass(context.provider.capabilities) || command === undefined)) {
      throw new PermissionError('bypass_refused', `Provider ${context.provider.id} cannot run this bypass session: bypass requires file and process network limits and a working tool-call inspector. Start a new session in another permission mode.`);
    }
    return {
      settings: {
        permissions: { ask: policy.ask, deny: policy.deny },
        ...(policy.sandbox === undefined ? {} : { sandbox: policy.sandbox }),
        ...(command === undefined ? {} : { hooks: { PreToolUse: [{ type: 'command' as const, command, timeout: 10 }] } }),
      },
      ...(command === undefined || http ? {} : { replacesBaseHooks: ['PreToolUse' as const] }),
      env: policy.env,
    };
  }
}
