import type { ProviderCapabilities } from '../isolation/types';
import { isBashSandboxed } from '../permissions/policyBuilder';
import type { PermissionSettings } from '../permissions/types';
import type { HookSettings } from './hookSettings';

/** The form of the loopback entry of the CLI's Bash sandbox: `127.0.0.1:<port>` or `127.0.0.1` (0043 section 4.1). */
export type LoopbackEntryForm = 'port' | 'host';

/** What decides whether the profile's next launch is a Bash-sandbox session, apart from the profile's own Bash sandbox setting. */
export interface HookLaunchFacts {
  /** The user's own settings (`settings.json` of the profile's Claude directory) turn the CLI's sandbox on. */
  readonly userSandbox: boolean;
  /** The network capability of the profile's isolation provider; under `allowlist` the launch leaves the Bash sandbox off. */
  readonly providerNetwork: ProviderCapabilities['network'];
}

/** The answer of `hooks_settings`: the profile's hook settings, the form of the loopback entry the build writes and the facts of the next launch. */
export interface HookSettingsView extends HookSettings, HookLaunchFacts {
  readonly loopbackForm: LoopbackEntryForm;
}

/**
 * The rule of the launch (`PtySessionService`): a session is a Bash-sandbox session when the user's own settings turn
 * the sandbox on, or when the profile's Bash sandbox is on under a provider without an allowlist of its own. Only such
 * a session follows the loopback switch.
 */
export function launchesBashSandbox(facts: HookLaunchFacts, permissions: Pick<PermissionSettings, 'network'>): boolean {
  return facts.userSandbox || isBashSandboxed(permissions, { network: facts.providerNetwork });
}
