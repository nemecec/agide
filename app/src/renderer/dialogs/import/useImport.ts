import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ImportCandidate } from '../../../core/import/types';
import { command, messageOf, type Target, type Warning } from './commands';
import { batches, canUseTarget, refusals, sameSessionAllowed, submission, type SubmissionState } from './model';
import { debouncePreview } from './requests';
import { useMounted } from './useMounted';

interface Selection {
  selected: ImportCandidate[];
  setSelected: Dispatch<SetStateAction<ImportCandidate[]>>;
  sourceIds: string[];
  historyReady: boolean;
  leaveOut: (missing: ReadonlySet<string>, refused: ReadonlySet<string>) => void;
  first: () => void;
  isCurrent: () => boolean;
}

export function useImport(target: Target | undefined, queued: (ids: string[], rows: ImportCandidate[]) => void,
  fail: (message: string) => void, selection: Selection, destination = { folderId: '', ready: true }) {
  const { selected, setSelected, sourceIds, historyReady } = selection;
  const [same, setSame] = useState(false);
  const [submissionError, setSubmissionError] = useState('');
  const [folderTitle, setFolderTitle] = useState('Imported');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const mounted = useMounted();
  const [question, setQuestion] = useState<string>();
  const [armedQuestion, setArmedQuestion] = useState<string>();
  const [attempt, retry] = useState(0);
  const [preview, setPreview] = useState<{ selected: ImportCandidate[]; target: Target; warnings: Warning[] }>();
  // The sessions that this target refuses, with their reasons. They leave the selection. Another target may take them, and a new read of the list may find another directory, so either one asks again.
  const [refused, setRefused] = useState<{ row: ImportCandidate; warning: Warning }[]>([]);
  useEffect(() => { setRefused([]); }, [target, historyReady]);
  const ready = preview !== undefined && preview.selected === selected && preview.target === target;
  const warnings = ready ? preview.warnings : [];
  const allowSame = sameSessionAllowed(selected) && !warnings.some(w => w.kind === 'may_be_running');
  const existingFolder = target?.own ? destination.folderId : '';
  const state: SubmissionState = {
    selected, sourceIds, historyReady, same: same && allowSame, warnings, previewReady: ready,
    refused: new Set(refused.map(({ row }) => row.sessionId)),
    targetId: canUseTarget(target) ? target?.id : undefined, folderReady: destination.ready && !!(existingFolder || folderTitle.trim()),
    question, armedQuestion,
  };
  const decision = submission(state);
  const { confirmed, questionKey } = decision;
  const readState = () => ({ ...state, historyReady: state.historyReady && selection.isCurrent() });
  const latest = useRef(readState);
  useLayoutEffect(() => { latest.current = readState; });

  useEffect(() => {
    if (!confirmed) {
      setQuestion(undefined);
      setArmedQuestion(undefined);
      return;
    }
    const timer = setTimeout(() => setArmedQuestion(questionKey), 32);
    return () => clearTimeout(timer);
  }, [confirmed, questionKey]);

  useEffect(() => {
    if (!allowSame) setSame(false);
  }, [allowSame]);

  useEffect(() => {
    setPreview(undefined);
    if (!target || !canUseTarget(target) || !historyReady || !selected.length) return;
    const controller = new AbortController();
    const cancelPreview = debouncePreview(async () => {
      const previewState = submission(latest.current());
      if (previewState.blockedBy === 'history') return;
      const rows = previewState.selected;
      const warnings: Warning[] = [];
      for (const batch of batches(rows)) {
        const items = batch.map(({ sourceId, sessionId }) => ({ sourceId, sessionId }));
        warnings.push(...(await command('import_preview', { items, targetProfileId: target.id }, controller.signal)).warnings);
      }
      return warnings;
    }, warnings => {
      if (!warnings || !mounted.current) return;
      const { missing } = submission({ ...latest.current(), warnings });
      const newlyRefused = refusals(selected, warnings);
      if (newlyRefused.length) setRefused(current => [...current, ...newlyRefused]);
      if (missing.size || newlyRefused.length) selection.leaveOut(missing, new Set(newlyRefused.map(({ row }) => row.sessionId)));
      // A preview counts only for the selection that it was made for.
      setPreview({ selected, target, warnings });
    }, error => fail(messageOf(error)));
    return () => { cancelPreview(); controller.abort(); };
  }, [selected, sourceIds, target, historyReady, attempt, fail]);

  const enabled = !busy && (decision.blockedBy === undefined || decision.blockedBy === 'confirmation');
  async function submit() {
    if (!mounted.current || !enabled || !target || sending.current) return;
    const confirmation = confirmed ? questionKey : undefined;
    const press = submission(latest.current(), confirmation);
    if (press.blockedBy === 'confirmation') { setQuestion(press.questionKey); return; }
    if (press.blockedBy) return;
    setSubmissionError('');
    sending.current = true;
    setBusy(true);
    try {
      for (const batch of batches(press.ids)) {
        const facts = latest.current();
        const current = submission(facts, confirmation);
        if (!mounted.current || current.blockedBy || facts.targetId !== target.id || facts.same !== state.same) break;
        const planned = new Set(batch.map(item => item.sessionId));
        const items = current.ids.filter(item => planned.has(item.sessionId));
        if (!items.length) continue;
        const { importIds } = await command('import_run', {
          items, targetProfileId: target.id, mode: state.same ? 'in-place' : 'fork',
          ...(existingFolder ? { folderId: existingFolder } : { newFolderTitle: folderTitle.trim() }),
        });
        const done = new Set(items.map(item => item.sessionId));
        queued(importIds, current.selected.filter(row => done.has(row.sessionId)));
        if (!mounted.current) break;
        setSubmissionError('');
        setSelected(current => current.filter(row => !done.has(row.sessionId)));
      }
    } catch (error) {
      if (mounted.current) {
        setSubmissionError(messageOf(error));
        retry(n => n + 1);
        selection.first();
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return { selected: decision.selected, setSelected, same: state.same, setSame, allowSame, submissionError,
    folderTitle, setFolderTitle, busy, confirmed, earlier: decision.earlier, enabled, submit,
    refused: state.refused, warnings: [...warnings, ...refused.map(({ warning }) => warning)], warned: [...refused.map(({ row }) => row), ...decision.selected],
    canSelect: decision.canSelect, selectionLocked: decision.blockedBy === 'history' };
}
