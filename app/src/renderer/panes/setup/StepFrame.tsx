import { useId, useState, type ReactNode } from 'react';
import type { SetupStatus, StepStatus } from '../../../core/setup/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { Hint } from '../../ui/Hint';
import { TONE_ICONS, type Tone } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { applySetupStatus } from './setupStore';
import { CHECKABLE, canSkip, STATE_WORDS, stepSummary } from './setupModel';
import './setup.css';

const STATE_TONES: Readonly<Record<StepStatus['state'], Tone>> = { done: 'success', open: 'info', skipped: 'neutral' };

/**
 * The frame of every step view: the title with a state chip, the sentence of what the step does, the body of the step, and
 * the footer actions that apply. "Skip this step" dismisses the step's reminder, as Done does on the inbox card. "Check
 * again" runs the tool check of the login and GitHub steps. A completed step can repeat its tool check.
 */
export function StepFrame({ step, children }: { readonly step: StepStatus; readonly children: ReactNode }) {
  const heading = useId();
  const [busy, setBusy] = useState<'skip' | 'check' | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const done = step.state === 'done';

  const skip = async (): Promise<void> => {
    if (step.itemId === undefined) return;
    setBusy('skip');
    setProblem(undefined);
    const result = await api().invoke('inbox_resolve', { itemId: step.itemId, resolution: 'dismissed' });
    setBusy(undefined);
    if (!result.ok) setProblem(result.error.message);
  };

  const check = async (): Promise<void> => {
    setBusy('check');
    setProblem(undefined);
    const result = await api().invoke<SetupStatus>('setup_check', { steps: [step.id] });
    setBusy(undefined);
    if (result.ok) applySetupStatus(result.value);
    else setProblem(result.error.message);
  };

  const checkable = CHECKABLE.includes(step.id) && (!done || step.detail !== undefined);
  return (
    <section className="setup-step" data-testid="setup-step" data-step={step.id} data-state={step.state} aria-labelledby={heading}>
      <header className="setup-step-head">
        <h2 id={heading} className="setup-step-title">
          {step.title}
        </h2>
        <Chip tone={STATE_TONES[step.state]} {...(done ? { icon: TONE_ICONS.success.icon } : {})} label={STATE_WORDS[step.state]} data-testid="setup-state" />
      </header>
      <Hint className="setup-step-summary">{stepSummary(step.id)}</Hint>
      {step.detail === undefined ? null : <Notice tone="info">{step.detail}</Notice>}
      <div className="setup-step-body">{children}</div>
      {problem === undefined ? null : <Notice tone="danger">{problem}</Notice>}
      {!canSkip(step) && !checkable ? null : (
        <footer className="setup-step-footer">
          {canSkip(step) ? (
            <Button variant="quiet" data-testid="setup-skip" loading={busy === 'skip'} disabled={busy !== undefined} focusableWhenDisabled onClick={() => void skip()}>
              Skip this step
            </Button>
          ) : null}
          {checkable ? (
            <Button variant="quiet" data-testid="setup-check" loading={busy === 'check'} disabled={busy !== undefined} focusableWhenDisabled onClick={() => void check()}>
              {busy === 'check' ? 'Checking…' : 'Check again'}
            </Button>
          ) : null}
        </footer>
      )}
    </section>
  );
}
