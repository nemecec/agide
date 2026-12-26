import { hostTools, INCOMPLETE_CAUSE, INVALID_OPTIONS, launcherArgv, srtToolEnvironment, type AppStatePaths, type HostTools } from '../../isolation/index';
import type { PtyCommand } from '../../isolation/types';
import type { CheckEnvironment } from './ProcessCheckExecutor';

export interface CheckEnvironmentInput {
  /** The profile's isolation provider. */
  readonly provider: string;
  /** `permissions.network.bashSandbox` of the profile: the agent's shell ran confined, so the check may not run with more power. */
  readonly bashSandbox: boolean;
  readonly profileEnv: Readonly<Record<string, string>>;
  readonly srt: {
    readonly binary: string;
    readonly settingsDir: string;
    /** Where the state of the app lies, which no check may write. */
    readonly appState: AppStatePaths;
    readonly extraDenyRead?: readonly string[] | undefined;
    /** The entries of the isolation options that are not valid: no check runs while there is one, since a denial could be missing. */
    readonly invalidOptions?: readonly string[];
    /** Finds `srt` and `node` outside the directories the profile's agents may write. Defaults to the shared instance of the app. */
    readonly hostTools?: HostTools | undefined;
  };
}

/**
 * Where the project check runs (0040 sections 6 and 17): never with more power than the agent had. A profile with the
 * Bash sandbox on, or the `srt` provider, runs the check under `srt` with writes limited to its checkout, its temporary directory and its cache clones, and the
 * check is `not_run` when `srt` is not installed. Only a profile without the sandbox runs it as a plain process,
 * which runs under the launcher shell as well.
 */
export function resolveCheckEnvironment(input: CheckEnvironmentInput): CheckEnvironment {
  const { provider, bashSandbox, profileEnv, srt } = input;
  if (provider === 'container') return { kind: 'unavailable', why: 'checks under the container provider are not connected in this build' };
  if (provider === 'srt' || bashSandbox) {
    if ((srt.invalidOptions ?? []).length > 0) return { kind: 'unavailable', why: `${INVALID_OPTIONS}; the status of the sandbox runtime in the isolation settings names it` };
    const tools = srt.hostTools ?? hostTools();
    if (tools.find(srt.binary) === undefined) return { kind: 'unavailable', why: unavailable(tools, srt.binary) };
    return {
      kind: 'ready',
      environment: srtToolEnvironment({ srtBinary: srt.binary, settingsDir: srt.settingsDir, appState: srt.appState, hostTools: tools, ...(srt.extraDenyRead === undefined ? {} : { extraDenyRead: srt.extraDenyRead }) }),
      profileEnv,
      enforcesNetwork: true,
    };
  }
  return { kind: 'ready', environment: { toolCommand: async (tool) => plainCommand(tool.argv, tool.cwd, tool.env) }, profileEnv, enforcesNetwork: false };
}

function unavailable(tools: HostTools, binary: string): string {
  if (tools.shadowed(binary) !== undefined) return 'the sandbox runtime exists only in a directory that an agent may write';
  return tools.incomplete() ? `the sandbox runtime was not found: ${INCOMPLETE_CAUSE}` : 'the sandbox runtime is not installed';
}

/** The program under the launcher shell too: Node reads a death by a signal it has no name for as exit 0 (see `launcherArgv`). */
function plainCommand(argv: readonly string[], cwd: string, env: Readonly<Record<string, string>>): PtyCommand {
  const [file = '', ...args] = launcherArgv(argv);
  return { file, args, cwd, env: { ...env } };
}
