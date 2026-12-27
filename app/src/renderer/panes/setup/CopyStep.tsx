import { useEffect, useRef, useState } from 'react';
import type { CopyListing, CopyPreview, CopyResult, StepStatus } from '../../../core/setup/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { RadioGroup, RadioItem } from '../../ui/RadioGroup';
import { applyInput, defaultChoice, refreshedChoice, type CopyChoice } from './copyModel';
import { CopyPreviewView } from './CopyPreviewView';
import { CopyResultView } from './CopyResultView';
import { refreshSetup } from './setupStore';

/** The value of the "Another folder" choice. A source path is absolute, so it never equals this. */
const OTHER = 'other';

/**
 * Copies settings from a Claude folder: the choice of a source, a preview with a checklist, and the result. The
 * preview and the result carry names and flags only; no value of a setting, variable, header or server entry is shown.
 */
export function CopyStep({ step }: { readonly step: StepStatus }) {
  const [listing, setListing] = useState<CopyListing | undefined>(undefined);
  const [selected, setSelected] = useState<string>('');
  const [other, setOther] = useState('');
  const [preview, setPreview] = useState<CopyPreview | undefined>(undefined);
  const [choice, setChoice] = useState<CopyChoice>({ items: [], servers: [], outsideLinks: [], replace: false });
  const latestChoice = useRef(choice);
  const [result, setResult] = useState<CopyResult | undefined>(undefined);
  const [busy, setBusy] = useState<'preview' | 'apply' | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const previewTicket = useRef(0);

  useEffect(() => {
    let live = true;
    void api()
      .invoke<CopyListing>('setup_copy_sources', {})
      .then((answer) => {
        if (!live) return;
        if (answer.ok) {
          setListing(answer.value);
          setSelected((current) => (current === '' ? (answer.value.sources[0]?.path ?? OTHER) : current));
        } else setProblem(answer.error.message);
      });
    return () => {
      live = false;
    };
  }, []);

  const source = selected === OTHER ? other.trim() : selected;
  const select = (value: string): void => {
    previewTicket.current += 1;
    setSelected(value);
    setPreview(undefined);
    setProblem(undefined);
  };

  const showPreview = async (event?: { preventDefault(): void }): Promise<void> => {
    event?.preventDefault();
    if (source === '' || busy !== undefined) return;
    const ticket = ++previewTicket.current;
    setBusy('preview');
    setResult(undefined);
    setProblem(undefined);
    const answer = await api().invoke<CopyPreview>('setup_copy_preview', { source });
    setBusy(undefined);
    if (ticket !== previewTicket.current) return;
    if (!answer.ok) {
      setPreview(undefined);
      return setProblem(answer.error.message);
    }
    setPreview(answer.value);
    latestChoice.current = defaultChoice(answer.value);
    setChoice(latestChoice.current);
  };

  const changeChoice = async (next: CopyChoice): Promise<void> => {
    const previous = latestChoice.current;
    latestChoice.current = next;
    setChoice(next);
    if (preview === undefined || busy !== undefined || next.outsideLinks.includes('settings.json') === previous.outsideLinks.includes('settings.json')) return;
    await refreshChoice(next);
  };

  const refreshChoice = async (next: CopyChoice): Promise<void> => {
    if (preview === undefined) return;
    const ticket = ++previewTicket.current;
    setBusy('preview');
    setProblem(undefined);
    let reviewed = next;
    for (;;) {
      const answer = await api().invoke<CopyPreview>('setup_copy_preview', { source: preview.typedSource ?? source, outsideLinks: reviewed.outsideLinks });
      if (ticket !== previewTicket.current) break;
      if (!answer.ok) { setProblem(answer.error.message); break; }
      if (latestChoice.current.outsideLinks.includes('settings.json') !== reviewed.outsideLinks.includes('settings.json')) { reviewed = latestChoice.current; continue; }
      setPreview(answer.value);
      latestChoice.current = refreshedChoice(answer.value, latestChoice.current);
      setChoice(latestChoice.current);
      break;
    }
    setBusy(undefined);
  };

  const apply = async (): Promise<void> => {
    if (busy !== undefined) return setProblem('Wait for the current copy operation to finish.');
    if (preview === undefined) return setProblem('Preview the selected source before copying.');
    setBusy('apply');
    setResult(undefined);
    setProblem(undefined);
    const answer = await api().invoke<CopyResult>('setup_copy_apply', applyInput(preview, choice));
    setBusy(undefined);
    if (latestChoice.current.outsideLinks.includes('settings.json') !== choice.outsideLinks.includes('settings.json')) await refreshChoice(latestChoice.current);
    if (!answer.ok) return setProblem(answer.error.message);
    setResult(answer.value);
    void refreshSetup();
  };

  return (
    <>
      {result === undefined ? null : <CopyResultView result={result} />}
      {step.state === 'done' && result === undefined && problem === undefined && busy === undefined ? <Notice tone="success">Settings were copied. You can copy more items below.</Notice> : null}
      <form className="setup-form" onSubmit={(event) => void showPreview(event)} data-testid="setup-copy-form">
        <fieldset className="setup-group" disabled={busy === 'apply'}>
          <legend className="setup-legend">Copy from</legend>
          <RadioGroup value={selected} onValueChange={select} aria-label="Source folder">
            {(listing?.sources ?? []).map((entry) => (
              <RadioItem
                key={entry.path}
                value={entry.path}
                data-testid="setup-copy-source"
                label={
                  <span className="setup-source">
                    {entry.label}
                    <span className="setup-path">{entry.path}</span>
                  </span>
                }
              />
            ))}
            <RadioItem value={OTHER} label="Another folder" data-testid="setup-copy-source-other" />
          </RadioGroup>
          <TextField
            label="Path of the other folder"
            mono
            value={other}
            onChange={(event) => {
              setOther(event.target.value);
              if (selected !== OTHER) select(OTHER);
              else {
                previewTicket.current += 1;
                setPreview(undefined);
              }
            }}
          />
        </fieldset>
        <div className="setup-actions">
          <Button type="submit" variant={preview === undefined ? 'primary' : 'secondary'} data-testid="setup-copy-preview-button" loading={busy === 'preview'} disabled={source === '' || busy !== undefined} focusableWhenDisabled>
            {busy === 'preview' ? 'Reading…' : 'Preview'}
          </Button>
          <Hint>The source folder is never changed. Nothing is copied before you press Copy.</Hint>
        </div>
      </form>
      {problem === undefined ? null : <Notice tone="danger">{problem}</Notice>}
      {preview === undefined ? null : <><p>Copy from {preview.source}</p><CopyPreviewView preview={preview} choice={choice} busy={busy === 'apply'} refreshing={busy === 'preview'} onChange={(next) => void changeChoice(next)} onApply={() => void apply()} /></>}
    </>
  );
}
