import { changeLayout } from '../layout/changeLayout';
import type { LayoutViewState } from '../layout/useLayoutState';
import type { Operation } from './swarm/openSwarmPane';

const listeners = new Set<(instanceId: string, config: Record<string, unknown>) => void>();

export function requestPaneOpen(instanceId: string, config: Record<string, unknown>): void {
  for (const listener of listeners) listener(instanceId, config);
}

export function onPaneOpen(instanceId: string, listener: (config: Record<string, unknown>) => void): () => void {
  const receive = (id: string, config: Record<string, unknown>): void => { if (id === instanceId) listener(config); };
  listeners.add(receive);
  return () => { listeners.delete(receive); };
}

export async function openRequestedPane(plan: (view: LayoutViewState) => Operation[] | undefined, failure: string): Promise<string | undefined> {
  let requested: { id: string; config: Record<string, unknown> } | undefined;
  const problem = await changeLayout((view) => {
    const patch = plan(view);
    const update = patch?.find((operation) => /^\/instances\/[^/]+\/config$/.test(operation.path));
    requested = update === undefined ? undefined : { id: update.path.split('/')[2]!, config: update.value as Record<string, unknown> };
    return patch;
  }, failure);
  if (problem === undefined && requested !== undefined) requestPaneOpen(requested.id, requested.config);
  return problem;
}
