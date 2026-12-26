import { changeLayout } from '../../layout/changeLayout';
import type { LayoutViewState } from '../../layout/useLayoutState';
import { planOpenPane, type Operation } from '../swarm/openSwarmPane';

export function planOpenActivityPane(view: Pick<LayoutViewState, 'layout'>): Operation[] | undefined {
  return planOpenPane(view, { type: 'agide/assistant', config: {}, idPrefix: 'assistant', subject: 'activity', matches: () => true });
}
export function openActivityPane(): Promise<string | undefined> {
  return changeLayout(planOpenActivityPane, 'The layout has no place for the Activity view.');
}
