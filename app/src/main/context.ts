import type { ProposalService } from '../core/proposals';
import type { ReaderService } from '../core/readers';
import type { JanitorModuleService } from './modules/janitor';
import type { AccessBroker } from '../core/access/index';
import type { AgentsService } from '../core/agents/index';
import type { LayoutService } from '../core/blocks/index';
import type { BrowserService } from '../core/browser/index';
import type { CommandRegistry } from '../core/commands/index';
import type { FileService } from '../core/files/index';
import type { AppEventBus } from '../core/events/index';
import type { HookEndpoint } from '../core/hooks/index';
import type { AskService, InboxService, NoticeDelivery } from '../core/inbox/index';
import type { AppMcpServer } from '../core/mcp/index';
import type { MountService } from '../core/mounts/index';
import type { NoteService } from '../core/notes/index';
import type { PermissionService } from '../core/permissions/index';
import type { ProfileService, ResolvedProfile } from '../core/profile/index';
import type { SessionService } from '../core/session/index';
import type { SetupService } from '../core/setup/index';
import type { Database } from '../core/store/index';
import type { SwarmService } from '../core/swarm/index';
import type { TasksService } from '../core/tasks/index';
import type { ThemeService } from '../core/theme/service';
import type { TreeService } from '../core/tree/index';
import type { BrowserViews } from './browser/views';
import type { AssistantModuleService } from './modules/assistant';
import type { CoordModuleService } from './modules/coord';
import type { ExtensionsService } from './modules/extensions';
import type { ReviewModuleService } from './modules/review';
import type { SetupModuleOptions } from './modules/setup';

/** What every main-process module receives. */
export interface ModuleContext {
  readonly events: AppEventBus;
  readonly commands: CommandRegistry;
  readonly db: Database;
  /** Directory for the module's own files (Electron `userData`, the profile's data directory). */
  readonly dataDir: string;
  /**
   * The profile resolved before `ready`. Absent in tests and until profile resolution exists: the profile
   * module then runs one in-memory `default` profile on `dataDir`.
   */
  readonly profile?: ResolvedProfile;
  /** The app's logs and crash dump directories, which sandboxed programs of the app may not read. Absent in tests. */
  readonly protectedReadDirs?: readonly string[];
  /** Notifications and the dock badge. Absent in tests that run without Electron. */
  readonly desktop?: Desktop;
  /** Browser views of `browser-tab` leaves (0026). Absent in tests that run without Electron. */
  readonly browserViews?: BrowserViews;
  /** The tools, timers and directories that tests replace in the setup module (0052). Absent in the app. */
  readonly setup?: SetupModuleOptions;
}

export interface DesktopNotification {
  /** Profile name and project name (0021 section 10). */
  readonly title: string;
  /** One line of plain text. */
  readonly body: string;
  /** Runs after the window was focused. */
  readonly onClick?: () => void;
}

/** The Electron parts modules use, behind an interface so modules stay testable in plain Node. */
export interface Desktop {
  notify(notification: DesktopNotification): void;
  setBadgeCount(count: number): void;
  /**
   * Called when the Mac wakes from sleep (Electron `powerMonitor` `resume`); the inbox ticks its scheduler on it (0043 section 4.6).
   * `main/desktop.ts` implements it; it stays optional because test doubles of the profile and inbox tests leave it out.
   */
  onResume?(listener: () => void): () => void;
  /**
   * The dialogs and Finder of notes and mounts (0044 section 4.4). Each answers `undefined` when the user cancels. The path stays
   * in main: the renderer never sends one to a command. Absent until w-mounts builds them in `main/desktop.ts`; a handler that
   * needs one answers `failed` ("no dialog") without it. The end-to-end tests answer the dialogs through a hook of the implementation.
   */
  chooseSavePath?(defaultDir: string, defaultName: string): Promise<string | undefined>;
  /** One open dialog that accepts a file or a directory: `mount_create` and `mount_relink`. */
  chooseMountPath?(): Promise<string | undefined>;
  /** An open dialog for one existing file: `note_locate`. */
  chooseOpenFile?(): Promise<string | undefined>;
  /** Shows the path in Finder. No other program starts. */
  revealInFinder?(path: string): void;
  /** Called when the app window gains focus; the mount watcher walks every mount fully on it (0044 section 4.8). Absent until w-mounts builds it. */
  onFocus?(listener: () => void): () => void;
}

/**
 * Services the modules provide, in init order (0029, 0038, 0041, 0043, 0044, 0050): profile, tree, mcp, hooks, permissions, session,
 * layout, theme, inbox, ask, access, browser, extensions, agents, tasks, swarm, coord, review, notes, mounts, files, setup,
 * assistant, proposals, readers, janitor. `delivery` is shared by `ask`, `access` and `coord`.
 */
export interface Services {
  readonly profile: ProfileService;
  readonly tree: TreeService;
  readonly mcp: AppMcpServer;
  readonly hooks: HookEndpoint;
  readonly permissions: PermissionService;
  readonly sessions: SessionService;
  readonly layout: LayoutService;
  readonly theme: ThemeService;
  readonly inbox: InboxService;
  readonly delivery: NoticeDelivery;
  readonly ask: AskService;
  readonly access: AccessBroker;
  readonly browser: BrowserService;
  readonly extensions: ExtensionsService;
  readonly agents: AgentsService;
  readonly tasks: TasksService;
  readonly swarm: SwarmService;
  readonly coord: CoordModuleService;
  readonly review: ReviewModuleService;
  readonly notes: NoteService;
  readonly mounts: MountService;
  readonly files: FileService;
  readonly setup: SetupService;
  readonly assistant: AssistantModuleService;
  readonly proposals: ProposalService;
  readonly readers: ReaderService;
  readonly janitor: JanitorModuleService;
}

export interface ModuleHandle<S> {
  readonly service: S;
  /** Called on app quit, in reverse init order. */
  dispose?(): void | Promise<void>;
}
