import { z } from 'zod';
import { CommandError } from '../../core/commands/index';
import { HeldApprovalBroker } from '../../core/hooks/approvals/HeldApprovalBroker';
import { SessionGateRecorder } from '../../core/hooks/GateRecorder';
import { HttpHookEndpoint } from '../../core/hooks/HttpHookEndpoint';
import type { HookLaunchFacts, HookSettingsView } from '../../core/hooks/hookSettingsView';
import { LOOPBACK_ENTRY_FORM } from '../../core/hooks/httpHookSettings';
import { hookSettingsSchema, InMemoryHookEndpoint, resolveHookSettings, type HookEndpoint } from '../../core/hooks/index';
import { HttpAppMcpServer } from '../../core/mcp/HttpAppMcpServer';
import type { AppMcpServer } from '../../core/mcp/index';
import type { ProfileService } from '../../core/profile/index';
import type { ModuleContext, ModuleHandle } from '../context';

/**
 * The endpoint on the app's listener: the HTTP route `POST /hooks/<session>` on the MCP server's port. A server that
 * is not the app's HTTP server (a module test's fake) gets the in-memory endpoint, which no CLI can reach. The app's
 * server must listen already: the session service writes `http` hook entries for any endpoint, and an endpoint that no
 * listener serves would lose every hook without an error, since the CLI fails open.
 */
export function createHookEndpoint(mcp?: AppMcpServer): { endpoint: HookEndpoint; dispose: () => void } {
  if (mcp instanceof HttpAppMcpServer) {
    const port = mcp.listeningPort;
    if (port === undefined) throw new Error('the app MCP server does not listen yet; the hooks module starts after the mcp module');
    const endpoint = new HttpHookEndpoint({ port });
    return { endpoint, dispose: mcp.addRoute(endpoint.route) };
  }
  return { endpoint: new InMemoryHookEndpoint(), dispose: () => undefined };
}

const recorders = new WeakMap<HookEndpoint, SessionGateRecorder>();
const launchFacts = new WeakMap<HookEndpoint, () => HookLaunchFacts>();

/** Before the session module tells them: no sandbox in the user's settings, a provider without an allowlist of its own. */
const NO_LAUNCH_FACTS: HookLaunchFacts = { userSandbox: false, providerNetwork: 'none' };

/**
 * The session module, which has the providers and reads the user's settings for each launch, tells the hooks module
 * through this how the next launch of the profile decides on the Bash sandbox, so that `hooks_settings` reports it.
 */
export function provideHookLaunchFacts(endpoint: HookEndpoint, facts: () => HookLaunchFacts): void {
  launchFacts.set(endpoint, facts);
}

/**
 * The `GateRecorder` the hooks module made beside an endpoint (0043 section 4.1): the session module feeds it the gate
 * of each launch, and the hook mapper reads the inspector's record from it. Undefined for an endpoint of another origin.
 */
export function gateRecorderOf(endpoint: HookEndpoint): SessionGateRecorder | undefined {
  return recorders.get(endpoint);
}

/** The hooks module's service is the endpoint; the approval broker and the `GateRecorder` beside it go to the session and inbox modules. */
export interface HooksModuleHandle extends ModuleHandle<HookEndpoint> {
  readonly approvals: HeldApprovalBroker;
  readonly gates: SessionGateRecorder;
}

/**
 * Hooks module (0043 section 5). Owner: w-hooks for the endpoint, its route and the `GateRecorder`; w-approvals for
 * the approval broker, a reply contributor of `PermissionRequest` that holds the requests of PTY sessions for the
 * card (section 4.2); the inbox module connects it to the items. It comes after `mcp`, whose listener carries the hook
 * route, and before `session`, which receives the endpoint. The commands `hook_approval_answer` and `session_set_mode`
 * register in the session module, which has the sessions their handlers need; this module registers the user's
 * commands of the hook settings.
 */
export function init(ctx: ModuleContext, deps: { mcp: AppMcpServer; profile: ProfileService }): HooksModuleHandle {
  const { endpoint, dispose } = createHookEndpoint(deps.mcp);
  const gates = new SessionGateRecorder();
  recorders.set(endpoint, gates);
  const approvals = new HeldApprovalBroker({ endpoint, waitMinutes: () => resolveHookSettings(deps.profile.settings().hooks).approvalWaitMinutes });
  const offApprovals = [
    endpoint.addContributor(approvals),
    approvals.subscribe((approval) => ctx.events.emit({ type: 'hooks.approval_changed', itemId: approval.itemId, state: approval.state })),
  ];
  const view = (): HookSettingsView => ({
    ...resolveHookSettings(deps.profile.settings().hooks),
    loopbackForm: LOOPBACK_ENTRY_FORM,
    ...(launchFacts.get(endpoint)?.() ?? NO_LAUNCH_FACTS),
  });

  const unregister = [
    ctx.commands.register({
      id: 'hooks_settings',
      title: 'Hook settings',
      description:
        'Returns how the hooks of this profile reach the app: the transport, the approval wait, loopback under the Bash sandbox and the form of its entry, and whether the user\'s own settings or the isolation provider decide on the Bash sandbox of the next launch.',
      input: z.object({}).strict(),
      ui: {},
      mcp: false,
      mcpExempt: 'The settings screen of the user; an agent has no use for how its own hooks are delivered.',
      run: () => view(),
    }),
    ctx.commands.register({
      id: 'hooks_settings_set',
      title: 'Save hook settings',
      description: 'Stores hook settings of this profile, such as loopback for hooks under the Bash sandbox. They apply to sessions that start or resume afterwards.',
      input: hookSettingsSchema,
      ui: {},
      mcp: false,
      mcpExempt: 'Agents never change how their own hooks reach the app or open loopback for themselves.',
      run: (input) => {
        try {
          deps.profile.store.updateSettings(deps.profile.id, { hooks: { ...deps.profile.settings().hooks, ...input } });
        } catch (error) {
          throw new CommandError('invalid_input', error instanceof Error ? error.message : String(error));
        }
        return view();
      },
    }),
  ];

  return {
    service: endpoint,
    approvals,
    gates,
    dispose: () => {
      for (const off of [...unregister, ...offApprovals]) off();
      approvals.dispose();
      dispose();
    },
  };
}
