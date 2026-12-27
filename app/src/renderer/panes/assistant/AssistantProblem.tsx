import { useRef, useState } from 'react';
import type { AssistantStateView } from '../../../core/assistant/types';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { keyboardAtClick, openNode } from '../openNode';
import { openSetupStep } from '../setup/openSetupStep';
import { callAssistant } from './assistantStore';
import { statusText } from './assistantText';

export function AssistantProblem({ view, onStepShown, focusLeaf = false }: { view: AssistantStateView; onStepShown?: () => void; focusLeaf?: boolean }) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [problem, setProblem] = useState<string>();
  if (view.status !== 'signed_out' && view.status !== 'over_budget' && view.status !== 'blocked') return null;
  async function retry(recover = false) {
    if (pending.current) return;
    pending.current = true;
    const keyboard = keyboardAtClick();
    setBusy(true);
    setProblem(undefined);
    const result = await callAssistant<AssistantStateView>(recover ? 'assistant_preferences_make' : view.state.enabled ? 'assistant_enable' : 'assistant_disable');
    if (result.ok && (result.value?.status === 'ready' || result.value?.status === 'over_budget') && focusLeaf && view.state.enabled && result.value?.state.leafId) await openNode(result.value.state.leafId, keyboard);
    if (!result.ok) setProblem(result.message);
    pending.current = false;
    setBusy(false);
  }
  async function signIn() {
    setBusy(true);
    try {
      const message = await openSetupStep('login');
      setProblem(message);
      if (message === undefined) onStepShown?.();
    } catch (error) { setProblem(String(error)); }
    finally { setBusy(false); }
  }
  return <Banner data-testid="assistant-problem" data-status={view.status} tone={view.status === 'blocked' ? 'danger' : 'warning'}
    message={<>{statusText(view)}{problem && <> {problem}</>}</>}
    actions={<>{view.status === 'signed_out' && <Button size="sm" disabled={busy} onClick={() => void signIn()}>Sign in…</Button>}
      {view.blocked?.reason.startsWith('preferences_') && <Button size="sm" disabled={busy} onClick={() => void retry(true)}>Make a new preferences note</Button>}
      {view.status !== 'over_budget' && <Button size="sm" disabled={busy} onClick={() => void retry()}>Try again</Button>}</>} />;
}
