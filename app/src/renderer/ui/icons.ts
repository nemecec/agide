import {
  AlarmClock,
  ArrowLeft,
  ArrowRight,
  ArrowUpToLine,
  Ban,
  Boxes,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsDownUp,
  ChevronsUp,
  ChevronUp,
  Columns2,
  Reply,
  Rows2,
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
  CircleStop,
  FileDiff,
  CircleX,
  Clock,
  Copy,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FileText,
  File as FileGlyph,
  FolderSymlink,
  FileDown,
  FileSearch,
  FolderSearch,
  History,
  ListTree,
  Link2,
  HardDrive,
  FolderPlus,
  Gauge,
  GitMerge,
  Globe,
  Hand,
  Inbox,
  Info,
  LayoutDashboard,
  ListChecks,
  ListPlus,
  ListTodo,
  Lock,
  LoaderCircle,
  MessageCircleQuestionMark,
  MessageSquarePlus,
  MessageSquareText,
  Network,
  Minus,
  Monitor,
  Moon,
  OctagonX,
  PanelRight,
  Pause,
  Palette,
  Pencil,
  Play,
  Plus,
  Puzzle,
  Radio,
  RefreshCw,
  RotateCcwClock,
  RotateCw,
  Search,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestionMark,
  Square,
  SquareTerminal,
  StickyNote,
  Sun,
  Trash,
  TriangleExclamationPoint,
  Undo2,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';

export type IconComponent = LucideIcon;

/** One meaning: the glyph and the words that name it for assistive technology and tooltips. */
export interface IconSpec {
  readonly icon: IconComponent;
  readonly label: string;
}

export type Tone = 'info' | 'success' | 'warning' | 'danger' | 'neutral';

const spec = (icon: IconComponent, label: string): IconSpec => ({ icon, label });

export const SURFACE_ICONS = {
  folder: spec(Folder, 'Folder'),
  'folder-open': spec(FolderOpen, 'Open folder'),
  session: spec(SquareTerminal, 'Claude session'),
  'browser-tab': spec(Globe, 'Browser tab'),
  agent: spec(Bot, 'Agent'),
  task: spec(ListTodo, 'Task'),
  note: spec(StickyNote, 'Note'),
  mount: spec(HardDrive, 'Mount'),
  setup: spec(ListChecks, 'Setup step'),
} as const;
export type SurfaceKind = keyof typeof SURFACE_ICONS;

/** The glyphs of the entries drawn under a mount leaf; a link that leaves the mount has its own. */
export const MOUNT_ENTRY_ICONS = {
  directory: spec(Folder, 'Folder'),
  file: spec(FileText, 'File'),
  link: spec(Link2, 'Link'),
  'link-out': spec(FolderSymlink, 'Points outside the mount'),
  other: spec(FileGlyph, 'Other file'),
} as const;
export type MountEntryKind = keyof typeof MOUNT_ENTRY_ICONS;

/** The glyphs of the note pane's toolbar and menu (0044 section 4.11), so that w-editor edits no file of the ui folder. */
export const NOTE_ICONS = {
  outline: spec(ListTree, 'Outline'),
  'save-to-file': spec(FileDown, 'Save to file'),
  history: spec(History, 'Revisions'),
  reveal: spec(FolderSearch, 'Reveal in Finder'),
  locate: spec(FileSearch, 'Locate the file'),
} as const;
export type NoteIconKind = keyof typeof NOTE_ICONS;

/** The glyphs of the review diff's toolbar, thread zones and file list (0047 section 5.7), so that w-review-ui edits no file of the ui folder. */
export const REVIEW_ICONS = {
  'next-hunk': spec(ChevronDown, 'Next hunk'),
  'previous-hunk': spec(ChevronUp, 'Previous hunk'),
  'next-file': spec(ChevronsDown, 'Next file'),
  'previous-file': spec(ChevronsUp, 'Previous file'),
  'collapse-unchanged': spec(ChevronsDownUp, 'Collapse unchanged lines'),
  'side-by-side': spec(Columns2, 'Side by side'),
  inline: spec(Rows2, 'Inline'),
  reply: spec(Reply, 'Reply'),
  edited: spec(Pencil, 'Edited by you'),
} as const;
export type ReviewIconKind = keyof typeof REVIEW_ICONS;

/** The glyphs of the extensions section and of the toolbar buttons, so that the interface builder edits no file of the ui folder. */
export const EXTENSION_ICONS = {
  extension: spec(Puzzle, 'Extension'),
  verified: spec(ShieldCheck, 'Verified'),
  unverified: spec(ShieldAlert, 'Not verified'),
  stale: spec(Clock, 'Out of date'),
  'find-in-browsers': spec(Search, 'Find in Chrome and Ardia'),
  update: spec(RefreshCw, 'Update available'),
  rollback: spec(Undo2, 'Roll back'),
  blocked: spec(Ban, 'Blocked request'),
  allow: spec(Check, 'Allow'),
  'reload-tabs': spec(RotateCw, 'Reload tabs'),
} as const;
export type ExtensionIconKind = keyof typeof EXTENSION_ICONS;

export const PANE_ICONS = {
  inbox: spec(Inbox, 'Inbox'),
  usage: spec(Gauge, 'Usage'),
  'agent-history': spec(RotateCcwClock, 'Agent history'),
  settings: spec(Settings, 'Settings'),
  layout: spec(LayoutDashboard, 'Layout'),
  swarm: spec(Network, 'Swarm'),
  review: spec(FileDiff, 'Review'),
  coord: spec(Boxes, 'Resources'),
} as const;
export type PaneKind = keyof typeof PANE_ICONS;

/** The lease glyphs of the coordination pane and the lease chip of a session leaf. */
export const COORD_ICONS = {
  holds: spec(Lock, 'Holds a lease'),
  waits: spec(Clock, 'Waits for a lease'),
  hold: spec(Hand, 'Hold for me'),
} as const;
export type CoordIconKind = keyof typeof COORD_ICONS;

export const STATUS_ICONS = {
  busy: spec(LoaderCircle, 'Busy'),
  waiting: spec(MessageCircleQuestionMark, 'Waiting'),
  failed: spec(CircleX, 'Failed'),
  done: spec(CircleCheck, 'Done'),
  idle: spec(CircleDashed, 'Idle'),
  exited: spec(Square, 'Exited'),
  queued: spec(Clock, 'Queued'),
  interrupted: spec(Pause, 'Interrupted'),
  stopped: spec(CircleStop, 'Stopped'),
} as const;
export type StatusKind = keyof typeof STATUS_ICONS;

export const STATUS_TONES: Readonly<Record<StatusKind, Tone>> = {
  busy: 'info',
  waiting: 'warning',
  failed: 'danger',
  done: 'success',
  idle: 'neutral',
  exited: 'neutral',
  queued: 'neutral',
  interrupted: 'neutral',
  stopped: 'neutral',
};

/** The glyph of an inbox kind and the tone it is drawn in. The kind name always shows beside it. */
export const INBOX_KIND_ICONS = {
  approval: { ...spec(ShieldQuestionMark, 'Approval'), tone: 'warning' },
  reminder: { ...spec(AlarmClock, 'Reminder'), tone: 'info' },
  alert: { ...spec(TriangleExclamationPoint, 'Alert'), tone: 'warning' },
  failure: { ...spec(OctagonX, 'Failure'), tone: 'danger' },
  update: { ...spec(MessageSquareText, 'Update'), tone: 'neutral' },
  status: { ...spec(MessageSquareText, 'Status'), tone: 'neutral' },
} as const satisfies Record<string, IconSpec & { readonly tone: Tone }>;
export type InboxKind = keyof typeof INBOX_KIND_ICONS;

export const TONE_ICONS: Readonly<Record<Exclude<Tone, 'neutral'>, IconSpec>> = {
  info: spec(Info, 'Information'),
  success: spec(CircleCheck, 'Success'),
  warning: spec(TriangleExclamationPoint, 'Warning'),
  danger: spec(CircleExclamationPoint, 'Error'),
};

export const ACTION_ICONS = {
  add: spec(Plus, 'Add'),
  back: spec(ArrowLeft, 'Back'),
  forward: spec(ArrowRight, 'Forward'),
  reload: spec(RotateCw, 'Reload'),
  stop: spec(X, 'Stop'),
  'observe-on': spec(Eye, 'Observation on'),
  'observe-off': spec(EyeOff, 'Observation off'),
  live: spec(Radio, 'Live'),
  'needs-answer': spec(Hand, 'Needs answer'),
  'open-in-chrome': spec(ExternalLink, 'Open in Chrome'),
  more: spec(Ellipsis, 'More'),
  close: spec(X, 'Close'),
  remove: spec(Trash, 'Remove'),
  rename: spec(Pencil, 'Rename'),
  copy: spec(Copy, 'Copy'),
  search: spec(Search, 'Search'),
  undo: spec(Undo2, 'Undo'),
  trust: spec(ShieldCheck, 'Trust'),
  'permission-mode': spec(Lock, 'Permission mode'),
  'new-folder': spec(FolderPlus, 'New folder'),
  'new-task': spec(ListPlus, 'New task'),
  'new-swarm': spec(Network, 'New swarm'),
  pause: spec(Pause, 'Pause'),
  resume: spec(Play, 'Resume'),
  'send-message': spec(Send, 'Send message'),
  results: spec(FileText, 'Results'),
  'open-to-side': spec(PanelRight, 'Open to the side'),
  devtools: spec(Wrench, 'Developer tools'),
  settings: spec(Settings, 'Settings'),
  comment: spec(MessageSquarePlus, 'Comment on this line'),
  merge: spec(GitMerge, 'Merge accepted work'),
  escalate: spec(ArrowUpToLine, 'Raise the rung'),
  'mark-seen': spec(CheckCheck, 'Mark seen'),
} as const;
export type ActionKind = keyof typeof ACTION_ICONS;

export const THEME_ICONS = {
  light: spec(Sun, 'Light'),
  dark: spec(Moon, 'Dark'),
  system: spec(Monitor, 'System'),
  picker: spec(Palette, 'Theme'),
} as const;
export type ThemeKind = keyof typeof THEME_ICONS;

/** Glyphs the components draw by themselves. */
export const CONTROL_ICONS = {
  disclosure: ChevronRight,
  menu: ChevronDown,
  check: Check,
  indeterminate: Minus,
  invalid: CircleX,
  loading: LoaderCircle,
} as const;
