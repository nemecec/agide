import { srtHostNotice } from '../permissions/hosts';
import { permissionSettingsOf } from '../permissions/defaults';
import { join } from 'node:path';
import { containerClaudeDir } from '../session/profileLaunch';
import { z } from 'zod';
import { CommandError, type CommandRegistry } from '../commands/index';
import type { ProfileService } from '../profile/types';
import type { AppStatePaths } from './appState';
import { describeProvider } from './capabilityStatement';
import { resolveClaudeBinary } from '../session/env';
import { ContainerProvider, ownerIdOf } from './ContainerProvider';
import type { ProfileHostTools } from './profileHostTools';
import { parseIsolationOptions, readIsolationOptions, type IsolationOptions } from './providerOptions';
import type { IsolationStatus, ProviderRow } from './statusTypes';
import { IsolationProviders } from './providerRegistry';
import { SrtProvider } from './SrtProvider';
import { spellings } from './srtSettings';
import { IsolationError, type IsolationProvider, type ProviderId } from './types';

export interface ProviderSetup {
  /** Host directory for 0600 session files, `<profile data>/sessions`. */
  readonly sessionFilesDir: string;
  /** The profile's data directory, for provider state such as generated srt settings. */
  readonly dataDir: string;
  /** The profile's `isolation.options`, read before each provider is built. */
  readonly options: () => unknown;
  /** Where the state of the app lies, which no launch of a provider that confines writes may make writable. */
  readonly appState: AppStatePaths;
  /** The profile database, which an srt session may not read. */
  readonly profileDatabase?: string;
  /** The `profiles` directory of the app root: an srt session may not read the database of any profile. */
  readonly profilesDirectory?: string;
  /** The directory of this profile below `profilesDirectory`: an srt session reads no other profile's directory, only this one. */
  readonly profileDirectory?: string;
  /** The lock directory of the machine, which an srt session may not read. */
  readonly machineLockDirectory?: string;
  /** The profile's Bash sandbox: while it is on, the local provider records its launches in `host.writable`. */
  readonly bashSandbox?: () => boolean;
  /**
   * The host tools of the profile process and the registry they read (`createProfileHostTools`), as one value: every
   * provider gets both or neither, so no provider adds its launches to a registry that the tools do not read. Without
   * it each provider builds its own tools over a registry of its own.
   */
  readonly host?: ProfileHostTools;
}

const hostToolOptions = (setup: ProviderSetup) => (setup.host === undefined ? {} : { hostTools: setup.host.tools, writable: setup.host.writable });

/** The programs that the profile configures for the host: the `srt` of its sessions and checks, the docker client and the Claude CLI. A launch may not hold the only copy of one (`HostTools.refuseHolding`). */
function configuredPrograms(setup: ProviderSetup): string[] {
  const options = readIsolationOptions(setup.options());
  return [options.srtBinary ?? process.env['AGIDE_SRT_BIN'] ?? 'srt', options.dockerBinary ?? 'docker', resolveClaudeBinary(process.env)];
}

/** The providers a profile can choose. `fake`, `openshell` and `ssh` are not offered. */
export const CHOOSABLE_PROVIDERS: readonly ProviderId[] = ['local', 'srt', 'container'];

/** Builds the srt or container provider of a profile process for a stored value of `isolation.options`. */
export function buildIsolatingProvider(id: ProviderId, setup: ProviderSetup, stored: unknown): IsolationProvider {
  const { options, invalid } = parseIsolationOptions(stored);
  if (id === 'srt') {
    return new SrtProvider({
      sessionFilesDir: setup.sessionFilesDir,
      srtBinary: options.srtBinary ?? process.env['AGIDE_SRT_BIN'] ?? 'srt',
      settingsDir: join(setup.dataDir, 'isolation', 'srt'),
      appState: setup.appState,
      ...hostToolOptions(setup),
      hostPrograms: () => configuredPrograms(setup),
      ...(invalid.length === 0 ? {} : { invalidOptions: invalid }),
      ...(options.extraWritePaths === undefined ? {} : { extraWritePaths: options.extraWritePaths }),
      // The settings of every session name its directories and hosts. srt reads its own before the sandbox starts, so no agent needs the directory.
      extraDenyRead: [...(options.extraDenyRead ?? []), ...spellings(setup.dataDir).flatMap((data) => ['srt', 'srt-checks'].map(name => join(data, 'isolation', name)))],
      ...(setup.profileDatabase === undefined ? {} : { profileDatabase: setup.profileDatabase }),
      ...(setup.profilesDirectory === undefined ? {} : { profilesDirectory: setup.profilesDirectory }),
      ...(setup.profileDirectory === undefined ? {} : { profileDirectory: setup.profileDirectory }),
      ...(setup.machineLockDirectory === undefined ? {} : { machineLockDirectory: setup.machineLockDirectory }),
    });
  }
  if (id !== 'container') throw new IsolationError('unsupported', `the isolation provider ${id} is not built from options`);
  return new ContainerProvider({
    sessionFilesDir: setup.sessionFilesDir,
    dockerBinary: options.dockerBinary ?? 'docker',
    image: options.containerImage ?? 'agide-claude',
    claudeConfigDir: containerClaudeDir(setup.dataDir),
    appState: setup.appState,
    user: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    ownerId: ownerIdOf(setup.dataDir),
    ...hostToolOptions(setup),
    hostPrograms: () => configuredPrograms(setup),
  });
}

/** The providers of a profile process, with the setup they are built from, so the commands can try options that are not saved yet. */
class ConfiguredProviders extends IsolationProviders {
  private readonly builtFrom = new Map<ProviderId, string>();

  constructor(readonly setup: ProviderSetup) {
    super({
      sessionFilesDir: setup.sessionFilesDir,
      ...hostToolOptions(setup),
      ...(setup.bashSandbox === undefined ? {} : { bashSandbox: setup.bashSandbox }),
      hostPrograms: () => configuredPrograms(setup),
    });
  }

  /** Built anew after a change of the stored options, so a denial that the user adds or corrects by hand holds from the next launch. */
  override get(id: ProviderId): IsolationProvider {
    const options = id === 'local' ? '' : JSON.stringify(this.setup.options() ?? null);
    if (this.builtFrom.get(id) !== options) this.reset(id);
    const provider = super.get(id);
    this.builtFrom.set(id, options);
    return provider;
  }
}

/** The providers a profile process offers: `local`, plus `srt` and `container` built from the profile's options on first use. */
export function createIsolationProviders(setup: ProviderSetup): IsolationProviders {
  const providers = new ConfiguredProviders(setup);
  providers.register('srt', () => buildIsolatingProvider('srt', setup, setup.options()));
  providers.register('container', () => buildIsolatingProvider('container', setup, setup.options()));
  return providers;
}

async function rowOf(id: ProviderId, provider: IsolationProvider): Promise<ProviderRow> {
  const check = await provider.check();
  const statement = describeProvider(id, provider.capabilities);
  if (!check.ok) return { id, check, statement, selectable: false, selectableReason: check.reason };
  if (!statement.verifiedWithClaude) return { id, check, statement, selectable: false, selectableReason: 'No real claude has run in it yet.' };
  return { id, check, statement, selectable: true };
}

const optionsInput = z.object({
  srtBinary: z.string().trim().min(1).max(512).optional(),
  dockerBinary: z.string().trim().min(1).max(512).optional(),
  containerImage: z.string().trim().min(1).max(256).optional(),
});

const choosable = z.enum(['local', 'srt', 'container']);

export interface IsolationCommandDeps {
  readonly providers: IsolationProviders;
  readonly profile: ProfileService;
}

/**
 * Commands of the isolation setup: `isolation_status` lists the providers with their check and capability
 * statement (optionally with options to try), `isolation_set_provider` saves the choice once the provider passes
 * its check. Not tools: an agent does not choose its own isolation. Returns the functions that unregister them.
 */
export function registerIsolationCommands(commands: CommandRegistry, deps: IsolationCommandDeps): (() => void)[] {
  /** The stored options with `tried` over them. An entry that is not valid stays in them: it is the user's to correct, and a choice of a provider does not remove it. */
  const withStored = (tried: IsolationOptions): unknown => {
    const { options } = deps.profile.settings().isolation;
    if (Object.keys(tried).length === 0) return options;
    if (options != null && (typeof options !== 'object' || Array.isArray(options))) throw new CommandError('failed', 'Correct isolation.options in the settings.json of the profile: it must be an object.');
    return { ...options, ...tried };
  };
  const candidate = (id: ProviderId, tried: IsolationOptions): IsolationProvider => {
    const setup = deps.providers instanceof ConfiguredProviders ? deps.providers.setup : undefined;
    if (id === 'local' || setup === undefined || Object.keys(tried).length === 0) return deps.providers.get(id);
    return buildIsolatingProvider(id, setup, withStored(tried));
  };

  return [
    commands.register({
      id: 'isolation_status',
      title: 'Isolation status',
      description: 'Lists the isolation providers with their check result and what each isolates, and says which one the profile uses. Options given are tried without saving them.',
      input: optionsInput,
      ui: false,
      mcp: false,
      run: async (input): Promise<IsolationStatus> => {
        const { provider: selected, options } = deps.profile.settings().isolation;
        const providers = await Promise.all(CHOOSABLE_PROVIDERS.map((id) => rowOf(id, candidate(id, input))));
        const network = permissionSettingsOf(deps.profile.settings(), { isDefaultProfile: deps.profile.id === 'default' }).network;
        const notices = [srtHostNotice(network.deny, true), srtHostNotice(network.allow, false)].filter((notice): notice is string => notice !== undefined);
        return { selected, options: { ...readIsolationOptions(options), ...input }, providers: providers.map((row) => row.id === 'srt' ? { ...row, statement: { ...row.statement, notes: [...row.statement.notes, ...notices] } } : row) };
      },
    }),
    commands.register({
      id: 'isolation_set_provider',
      title: 'Choose isolation provider',
      description: 'Sets the provider the profile launches sessions through, with optional paths or image. Refused when the provider fails its check.',
      input: optionsInput.extend({ provider: choosable }),
      ui: false,
      mcp: false,
      run: async (input) => {
        const { provider: id, ...tried } = input;
        const row = await rowOf(id, candidate(id, tried));
        if (!row.selectable) {
          const fix = row.check.ok ? '' : (row.check.fix ?? '');
          throw new CommandError('failed', [row.selectableReason ?? 'The provider is not available.', fix].filter(Boolean).join(' '));
        }
        deps.profile.store.updateSettings(deps.profile.id, { isolation: { provider: id, options: withStored(tried) } });
        return { provider: id };
      },
    }),
  ];
}
