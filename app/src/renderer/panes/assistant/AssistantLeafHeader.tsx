import type { AssistantStateView } from '../../../core/assistant/types';
import { api } from '../../api';
import { openDialog } from '../../dialogs/dialogStore';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { NOT_OFFERED_TEXT, PASTE_WARNING } from './assistantText';
import { AssistantProblem } from './AssistantProblem';
import { OpenLaunchBanner } from './OpenLaunchBanner';
import { useAssistant } from './assistantStore';

export function headerOf(view: AssistantStateView | undefined, sessionId: string, nodeId?: string) {
  if (!view) return undefined;
  if (nodeId !== undefined && view.unretired.includes(nodeId)) return 'former';
  const present = view.state.sessionId === sessionId || (nodeId !== undefined && view.state.leafId === nodeId);
  if (!present) return undefined;
  return view.status;
}

export function AssistantLeafHeader({ sessionId, nodeId }: { sessionId: string; nodeId?: string | undefined }) {
  const { view } = useAssistant();
  const kind = headerOf(view, sessionId, nodeId);
  if (kind === undefined || view === undefined) return null;
  return (
    <div data-testid="assistant-header" data-kind={kind} onClick={(event) => event.stopPropagation()}>
      {!view.offered ? <Banner tone="info" message={NOT_OFFERED_TEXT} /> : kind === 'former' ? (
        <Banner tone="warning" message={"This leaf is of an earlier session of the assistant. The app could not check that it may remove it, so it stays. " + (view.state.enabled ? "Resume starts the assistant fresh or shows its present leaf." : "To continue, turn the assistant on in Profile settings.")}
          actions={view.state.leafId === undefined ? undefined : <Button size="sm" onClick={() => void api().invoke('ui_focus_node', { nodeId: view.state.leafId })}>Show the present leaf</Button>} />
      ) : kind === 'off' ? (
        <Banner tone="info" message="The assistant is off." actions={<Button size="sm" onClick={() => openDialog({ kind: 'settings' })}>Profile settings…</Button>} />
      ) : <>{(kind === 'starting' || kind === 'ready' || kind === 'over_budget') && <Banner tone="info" message={PASTE_WARNING} />}
        <AssistantProblem view={view} focusLeaf /></>}
      {view.offered && kind !== 'former' && kind !== 'off' && <OpenLaunchBanner sessionId={sessionId} />}
    </div>
  );
}
