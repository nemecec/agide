import type { Relation } from '../../../../core/import/types';
import { parseUserRef } from '../../../../core/sessionrefs/extractRefs';
import { api, invokeWithSignal } from '../../../api';

interface Criteria {
  text: string;
  ref: string;
  relation: Relation | 'any';
}
interface FilterState extends Criteria {
  active: boolean;
  invalid: boolean;
  pending: boolean;
  error: string;
  folderText: string;
  leafIds: readonly string[] | null;
  resultCriteria: string | null;
}
const empty: FilterState = { text: '', ref: '', relation: 'any', active: false, invalid: false, pending: false, error: '', folderText: '', leafIds: null, resultCriteria: null };
export const refHint = 'Enter a Jira key or a pull request.';

export function createTreeFilter(clock: Pick<Window, 'setTimeout' | 'clearTimeout'> = window) {
  let state = empty;
  let timer: number | undefined;
  let waiting = false;
  let stale = false;
  let request: AbortController | undefined;
  const listeners = new Set<() => void>();
  function publish(next: FilterState) {
    state = next;
    listeners.forEach(listener => listener());
  }
  function cancel() {
    clock.clearTimeout(timer);
    waiting = false;
    stale = false;
    request?.abort();
    request = undefined;
  }
  function change(fields: Partial<Criteria>) {
    cancel();
    const next = { ...state, ...fields };
    const text = next.text.trim();
    const ref = parseUserRef(next.ref);
    if (ref?.kind === 'jira' && next.relation === 'review') next.relation = 'any';
    const relation = next.relation;
    const invalid = !!next.ref && !ref;
    const active = !!(text || next.ref || relation !== 'any');
    const criteria = JSON.stringify([text, ref?.key ?? next.ref, relation]);
    if (!active || invalid) {
      publish({ ...next, active, invalid, error: '', pending: false, folderText: '', leafIds: invalid ? [] : null, resultCriteria: invalid ? criteria : null });
      return;
    }
    publish({ ...next, active, invalid, error: '', pending: true });
    waiting = true;
    timer = clock.setTimeout(async () => {
      waiting = false;
      const current = new AbortController();
      request = current;
      try {
        const result = await invokeWithSignal<{ leafIds: string[] }>('session_refs_find',
          { ...(text && { text }), ...(ref && { ref: ref.key }), ...(relation !== 'any' && { relation }) }, current.signal);
        if (!result.ok) throw new Error(result.error.message);
        if (request === current) {
          const folderText = !ref && relation === 'any' ? text : '';
          request = undefined;
          publish({ ...state, pending: false, leafIds: result.value.leafIds, folderText, resultCriteria: criteria });
          if (stale) change({});
        }
      } catch (reason) {
        if (request === current) publish({ ...state, pending: false, folderText: '', leafIds: null, error: reason instanceof Error ? reason.message : 'Filter failed.' });
      } finally {
        if (request === current) request = undefined;
      }
    }, 200);
  }
  function refresh() {
    if (!state.active || waiting) return;
    if (request) stale = true;
    else change({});
  }
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mount() {
      const off = api().subscribe(event => {
        if (event.type === 'sessionrefs.changed' && (state.ref.trim() || state.relation !== 'any')) refresh();
      });
      return () => { off(); cancel(); state = empty; };
    },
    change, refresh,
    clear() { if (state.active || state.text || state.ref) { cancel(); publish(empty); } },
  };
}

export type TreeFilterStore = ReturnType<typeof createTreeFilter>;
