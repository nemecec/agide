import type { ReaderEvent } from '../readers/types';
import type { ProposalEvent } from '../proposals/types';
import type { AgentsEvent } from '../agents/types';
import type { BlocksEvent } from '../blocks/types';
import type { BrowserExtensionEvent } from '../browser/extensions/types';
import type { BrowserEvent } from '../browser/types';
import type { UiEvent } from '../commands/uiEvents';
import type { LockdirEvent } from '../coord/lockdir/lockdirState';
import type { CoordEvent } from '../coord/types';
import type { AccessEvent } from '../access/types';
import type { AssistantEvent } from '../assistant/types';
import type { AskEvent } from '../inbox/askTypes';
import type { InboxEvent } from '../inbox/types';
import type { TaskListEvent } from '../inbox/taskService';
import type { InboxViewEvent } from '../inbox/viewTypes';
import type { FileEvent } from '../files/types';
import type { HooksEvent } from '../hooks/types';
import type { ImportEvent, SessionRefsEvent } from '../import/types';
import type { MountEvent } from '../mounts/types';
import type { NoteEvent } from '../notes/types';
import type { SummaryEvent } from '../summary/types';
import type { PermissionsEvent } from '../permissions/types';
import type { ProfileEvent } from '../profile/types';
import type { QuickbarEvent } from '../quickbar/types';
import type { ReviewEvent } from '../review/types';
import type { SessionEvent } from '../session/types';
import type { SetupEvent } from '../setup/events';
import type { SwarmEvent } from '../swarm/types';
import type { TasksEvent } from '../tasks/types';
import type { TreeEvent } from '../tree/types';
import { EventBus } from './EventBus';

export { EventBus, type BaseEvent, type Unsubscribe } from './EventBus';

/** Every event on the app bus. A new module adds its event union here. All events cross IPC to the renderer. */
export type AppEvent =
  | TreeEvent
  | SessionEvent
  | UiEvent
  | ProfileEvent
  | BlocksEvent
  | InboxEvent
  | PermissionsEvent
  | BrowserEvent
  | BrowserExtensionEvent
  | AgentsEvent
  | TasksEvent
  | SwarmEvent
  | ReviewEvent
  | AskEvent
  | InboxViewEvent
  | TaskListEvent
  | HooksEvent
  | AccessEvent
  | SummaryEvent
  | NoteEvent
  | MountEvent
  | FileEvent
  /** `coord.*`: leases, figures, message counts and the names of changed settings, with no agent text (0050 section 5.9). */
  | CoordEvent
  /** `coord.lockdir_changed`: the state of the machine lock directory, with no message text and no path (0051 section 9.1). */
  | LockdirEvent
  | ImportEvent
  | SessionRefsEvent
  /** `setup.changed` and `setup.github_login`: the status of the profile setup and the state of the in-app GitHub sign-in (0052). */
  | SetupEvent
  /** `quickbar.open` and `quickbar.settings_changed`: the quick command bar opens, or its setting changed (0053). */
  | QuickbarEvent
  /** `assistant.changed` and `assistant.audit_added`: the assistant's switch and state changed, or its audit has a new row, with no agent text (0054). */
  | AssistantEvent
  /** A reader run ended with a typed result or a failure code. */
  | ReaderEvent
  /** A proposal changed state. */
  | ProposalEvent;

export type AppEventBus = EventBus<AppEvent>;

export const createAppEventBus = (): AppEventBus => new EventBus<AppEvent>();
