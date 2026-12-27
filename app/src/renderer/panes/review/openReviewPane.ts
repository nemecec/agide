import { openRequestedPane } from '../paneOpenRequests';
import type { LayoutViewState } from '../../layout/useLayoutState';
import { planOpenPane, type Operation } from '../swarm/openSwarmPane';

const REVIEW_PANE = 'agide/review';

/**
 * The layout patch that shows the review pane for a swarm: an existing review pane of the swarm gets the
 * changeset and moves to the front of its tab group; otherwise a pane is added next to the main surface.
 */
export function planOpenReviewPane(view: Pick<LayoutViewState, 'layout'>, swarmId: string, changesetId?: string): Operation[] | undefined {
  const config = { swarmId, ...(changesetId === undefined ? {} : { changesetId }) };
  return planOpenPane(view, { type: REVIEW_PANE, config, idPrefix: 'review', refreshConfig: true, matches: (instance) => instance.config?.['swarmId'] === swarmId });
}

/** Shows the review pane in the window's layout; resolves with a failure message, or undefined. */
export function openReviewPane(swarmId: string, changesetId?: string): Promise<string | undefined> {
  return openRequestedPane((view) => planOpenReviewPane(view, swarmId, changesetId), 'The layout has no place for the review pane.');
}
