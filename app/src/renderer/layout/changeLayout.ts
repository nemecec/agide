import { flushLayout } from './pendingLayout';
import { api } from '../api';
import type { LayoutViewState } from './useLayoutState';

const ATTEMPTS = 3;

/** A change planned on an older revision is refused with the revision the layout has. */
const isStale = (details: unknown): boolean => typeof (details as { currentRevision?: unknown } | undefined)?.currentRevision === 'number';

/**
 * Applies the patch that `plan` makes for the window's layout; resolves with a failure message, or undefined. The dock saves a
 * change of its tabs a moment after the user makes it, and that save can come between the read of the layout and the change
 * here. The plan is then made again from the layout that has the save. `noPlace` is the message when there is no plan.
 */
export async function changeLayout(plan: (view: LayoutViewState) => readonly object[] | undefined, noPlace: string): Promise<string | undefined> {
  await flushLayout();
  for (let attempt = 1; ; attempt += 1) {
    const view = await api().invoke<LayoutViewState>('layout_get');
    if (!view.ok) return view.error.message;
    const patch = plan(view.value);
    if (patch === undefined) return noPlace;
    const applied = await api().invoke('layout_apply', { layoutId: view.value.layoutId, expectedRevision: view.value.revision, patch });
    if (applied.ok) return undefined;
    if (attempt === ATTEMPTS || !isStale(applied.error.details)) return applied.error.message;
  }
}
