import { api } from '../../api';
import type { LayoutViewState } from '../../layout/useLayoutState';
import { planOpenPane, type Operation } from '../swarm/openSwarmPane';

const INBOX_PANE = 'agide/inbox';
const TITLE_MAX = 40;

/** The tab title of the inbox pane of a folder. */
export function inboxTitle(folderTitle: string): string {
  const name = folderTitle.length > TITLE_MAX ? `${folderTitle.slice(0, TITLE_MAX - 1)}…` : folderTitle;
  return `Inbox: ${name}`;
}

const isUnscopedInbox = (instance: { readonly config?: Record<string, unknown> | undefined }): boolean => typeof instance.config?.['folderId'] !== 'string';

/**
 * The layout patch that shows an inbox pane for a folder: a pane that is scoped to the folder already comes to the
 * front of its tab group; otherwise a pane is added next to the main surface, with the folder as its scope.
 */
export function planOpenFolderInbox(view: Pick<LayoutViewState, 'layout'>, folderId: string, folderTitle: string): Operation[] | undefined {
  return planOpenPane(view, {
    type: INBOX_PANE,
    config: { folderId, title: inboxTitle(folderTitle) },
    idPrefix: 'inbox',
    subject: folderId,
    matches: (instance) => instance.config?.['folderId'] === folderId,
  });
}

/** Shows the inbox pane of a folder in the window's layout; resolves with a failure message, or undefined. */
export async function openFolderInbox(folderId: string, folderTitle: string): Promise<string | undefined> {
  const view = await api().invoke<LayoutViewState>('layout_get');
  if (!view.ok) return view.error.message;
  const patch = planOpenFolderInbox(view.value, folderId, folderTitle);
  if (patch === undefined) return 'The layout has no place for the inbox pane.';
  const applied = await api().invoke('layout_apply', { layoutId: view.value.layoutId, expectedRevision: view.value.revision, patch });
  return applied.ok ? undefined : applied.error.message;
}

/**
 * The layout patch that shows an inbox pane without a folder scope (view All): the pane that exists comes to the front,
 * else one is added next to the main surface. `instanceId` names the pane that the patch shows.
 */
export function planOpenAllInbox(view: Pick<LayoutViewState, 'layout'>): { patch: Operation[]; instanceId: string } | undefined {
  const patch = planOpenPane(view, { type: INBOX_PANE, config: {}, idPrefix: 'inbox', subject: 'all', matches: isUnscopedInbox });
  const first = patch?.[0];
  if (patch === undefined || first === undefined) return undefined;
  const instanceId = first.op === 'add' ? first.path.split('/')[2] : first.value;
  return typeof instanceId === 'string' ? { patch, instanceId } : undefined;
}

/** Shows an inbox pane without a folder scope in the window's layout; resolves with its instance id or a failure message. */
export async function openAllInbox(): Promise<{ instanceId: string } | { message: string }> {
  const view = await api().invoke<LayoutViewState>('layout_get');
  if (!view.ok) return { message: view.error.message };
  const plan = planOpenAllInbox(view.value);
  if (plan === undefined) return { message: 'The layout has no place for the inbox pane.' };
  const applied = await api().invoke('layout_apply', { layoutId: view.value.layoutId, expectedRevision: view.value.revision, patch: plan.patch });
  return applied.ok ? { instanceId: plan.instanceId } : { message: applied.error.message };
}

/**
 * The layout as the tab strip shows it: an inbox pane of a folder takes the title of the folder's current name. The
 * stored layout is not changed, so a rename adds no layout revision and no undo step.
 */
export function withFolderInboxTitles<L extends LayoutViewState['layout']>(layout: L, names: Readonly<Record<string, string>>): L {
  let changed = false;
  const instances = Object.fromEntries(
    Object.entries(layout.instances).map(([id, instance]) => {
      const folderId = instance.config['folderId'];
      const name = typeof folderId === 'string' ? names[folderId] : undefined;
      if (instance.type !== INBOX_PANE || name === undefined || instance.config['title'] === inboxTitle(name)) return [id, instance];
      changed = true;
      return [id, { ...instance, config: { ...instance.config, title: inboxTitle(name) } }];
    }),
  );
  return changed ? { ...layout, instances } : layout;
}
