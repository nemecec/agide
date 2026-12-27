import type { NodeId } from '../../../core/tree/types';
import type { ItemKind, ItemSource, ItemState } from '../../../core/inbox/types';
import { plainText } from '../review/plainText';
import { BUILTIN_VIEWS, type InboxView, type InboxViewInput, type ViewSort } from '../../../core/inbox/viewTypes';

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export function ageOf(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

export const KIND_LABEL: Record<string, string> = {
  status: 'Update',
  input: 'Needs input',
  approval: 'Approval',
  review: 'Review',
  failure: 'Failure',
  reminder: 'Reminder',
  alert: 'Alert',
};

/** The next 09:00 local time after the instant. */
export function tomorrowMorning(now: Date = new Date()): Date {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(9, 0, 0, 0);
  return next;
}

/** Raw tool input of an approval item, with the characters that hide or reorder text as visible escapes. */
export function payloadText(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const input = (payload as { toolInput?: unknown }).toolInput;
  if (input === undefined) return undefined;
  return plainText(typeof input === 'string' ? input : JSON.stringify(input, null, 2), { multiline: true });
}

export { needsAnswer, orderItems } from '../../../core/inbox/views/rowOrder';

/** True when the text is a JSON object or array, which the card shows as code on an inset surface. */
export function isStructuredText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    return typeof JSON.parse(trimmed) === 'object';
  } catch {
    return false;
  }
}

export const STATE_LABEL: Record<ItemState, string> = { new: 'New', seen: 'Seen', snoozed: 'Snoozed', done: 'Done' };

export const SORT_LABEL: Record<ViewSort, string> = {
  urgency_then_time: 'Urgency, then newest',
  time: 'Newest first',
  project: 'Project name',
};

export const NAME_MAX = 60;
export const TEXT_MAX = 200;
const POSITION_MAX = 1000;

/**
 * The views one pane offers. A pane scoped to a folder shows the built-in views, which follow that folder, and the
 * saved views of that folder; an unscoped pane shows every view (0043 section 3).
 */
export function visibleViews(views: readonly InboxView[], paneFolder: NodeId | undefined): InboxView[] {
  return views.filter((view) => view.builtin || paneFolder === undefined || view.folderId === paneFolder);
}

/** The position that puts a new saved view after every view that exists. */
export const nextViewPosition = (views: readonly InboxView[]): number => Math.min(POSITION_MAX, Math.max(-1, ...views.map((view) => view.position)) + 1);

/** The title and help of an empty list for the view that is shown. */
export function emptyTextOf(view: InboxView): { readonly title: string; readonly help: string } {
  if (view.id === 'done') return { title: 'Nothing done yet', help: 'Items you finish appear here.' };
  if (view.builtin) return { title: 'Nothing waits for you', help: 'New items appear here.' };
  return { title: 'Nothing matches this view', help: 'Items that match its filter appear here.' };
}

/** What the dialog of a saved view edits. An empty list of kinds, states or sources matches all of them. */
export interface ViewForm {
  readonly name: string;
  readonly kinds: readonly ItemKind[];
  readonly states: readonly ItemState[];
  readonly sources: readonly ItemSource[];
  readonly minUrgency: 'any' | 'normal' | 'high';
  readonly text: string;
  readonly sort: ViewSort;
}

export function formFromView(view: InboxView, name: string): ViewForm {
  const { kinds, states, sources, minUrgency, text } = view.filter;
  return {
    name,
    kinds: kinds ?? [],
    states: states ?? [],
    sources: sources ?? [],
    minUrgency: minUrgency === 'normal' || minUrgency === 'high' ? minUrgency : 'any',
    text: text ?? '',
    sort: view.sort,
  };
}

/** The input of `inbox_view_save` for a form, or the line that tells the user what to fix. */
export function viewFromForm(form: ViewForm, target: { readonly id: string; readonly folderId: NodeId | null; readonly position: number }): { readonly input: InboxViewInput } | { readonly error: string } {
  const name = form.name.trim();
  if (name === '') return { error: 'Give the view a name.' };
  if (name.length > NAME_MAX) return { error: `A name has at most ${NAME_MAX} characters.` };
  const text = form.text.trim();
  if (text.length > TEXT_MAX) return { error: `The text has at most ${TEXT_MAX} characters.` };
  return {
    input: {
      ...target,
      name,
      sort: form.sort,
      filter: {
        ...(form.kinds.length === 0 ? {} : { kinds: form.kinds }),
        ...(form.states.length === 0 ? {} : { states: form.states }),
        ...(form.sources.length === 0 ? {} : { sources: form.sources }),
        ...(form.minUrgency === 'any' ? {} : { minUrgency: form.minUrgency }),
        ...(text === '' ? {} : { text }),
      },
    },
  };
}

/** A built-in view by id, or "All". */
export const builtinView = (id: string): InboxView => BUILTIN_VIEWS.find((view) => view.id === id) ?? (BUILTIN_VIEWS[0] as InboxView);

/** The app facts and agent summary carried by a browser approval. */
export function browserApprovalDetails(payload: unknown): import('../browser/ApprovalDetails').ApprovalDetailsValue | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const value = payload as Record<string, unknown>;
  if (typeof value['approvalId'] !== 'string') return undefined;
  const text = (key: string) => typeof value[key] === 'string' ? value[key] as string : undefined;
  return { origin: text('origin') ?? 'Unknown origin', tool: text('tool') ?? 'Unknown tool', summary: text('summary') ?? '', object: text('object'), appNote: text('appNote') };
}
