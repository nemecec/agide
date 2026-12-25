import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { ImportCandidate, ImportSource } from '../../../core/import/types';
import { command, messageOf } from './commands';
import { candidateQuery, defaultFilters, eligible } from './model';
import { createPager } from './requests';

export function useScan(changes: number, fail: (message: string) => void) {
  const [sources, setSources] = useState<ImportSource[]>([]);
  const excludedSources = useRef(new Set<string>());
  const [sourceIds, updateSourceIds] = useState<string[]>();
  const [filters, setFilters] = useState(defaultFilters);
  const [placesVersion, updatePlaces] = useState(0);
  const [restart, setRestart] = useState(0);
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [rows, setRows] = useState<ImportCandidate[]>([]);
  const [hasNext, setHasNext] = useState(false);
  const [pastFirst, setPastFirst] = useState(false);
  const [selected, setSelected] = useState<ImportCandidate[]>([]);
  const [checkedRevision, setCheckedRevision] = useState<number>();
  const [note, setNote] = useState('');
  function leaveOut(missing: ReadonlySet<string>, refused: ReadonlySet<string>) {
    setSelected(current => current.filter(row => !missing.has(row.sessionId) && !refused.has(row.sessionId)));
    setRows(current => current.map(row => missing.has(row.sessionId) ? { ...row, cwdExists: false } : row));
    setNote([missing.size && 'Sessions with an unavailable working directory were removed from the selection.',
      refused.size && 'Sessions whose working directory the target profile refused were removed from the selection.'].filter(Boolean).join(' '));
  }
  const currentRevision = useEffectEvent(() => changes);
  const selection = useEffectEvent(() => selected);
  const reconcile = useEffectEvent((fresh: Map<string, ImportCandidate>, checked: Set<string>) => {
    if (!selected.length) return;
    const kept = selected.flatMap(old => {
      const row = fresh.get(old.sessionId);
      if (!row && !checked.has(old.sessionId)) return [old];
      return row && row.sourceId === old.sourceId && eligible(row, { sourceIds: sourceIds ?? [], same: false }) ? [row] : [];
    });
    if (kept.length < selected.length) setNote('Unavailable sessions were removed from the selection.');
    setSelected(kept);
  });
  const lastQuery = useRef('');
  const pager = useRef<ReturnType<typeof createPager> | undefined>(undefined);

  function keepSources(ids: string[]) {
    setSelected(current => current.filter(row => eligible(row, { sourceIds: ids, same: false })));
    updateSourceIds(ids);
  }

  function chooseSources(ids: string[]) {
    const checked = new Set(ids);
    excludedSources.current = new Set(sources.map(source => source.sourceId).filter(id => !checked.has(id)));
    keepSources(ids);
  }

  useEffect(() => {
    const controller = new AbortController();
    updateSourceIds(undefined);
    setCheckedRevision(undefined);
    setRows([]);
    setHasNext(false);
    if (!cancelled) {
      setBusy(true);
      void command('import_sources', {}, controller.signal).then(({ sources: found }) => {
        if (controller.signal.aborted) return;
        setSources(found);
        const foundIds = found.map(source => source.sourceId);
        const excluded = excludedSources.current;
        excludedSources.current = new Set(foundIds.filter(id => excluded.has(id)));
        keepSources(foundIds.filter(id => !excluded.has(id)));
      }).catch(error => {
        if (!controller.signal.aborted) { fail(messageOf(error)); setBusy(false); }
      });
    }
    return () => { controller.abort(); };
  }, [placesVersion, cancelled, fail]);

  useEffect(() => {
    setCheckedRevision(undefined);
    setNote('');
    setRows([]);
    setHasNext(false);
    setPastFirst(false);
    if (sourceIds === undefined || cancelled) return;
    if (!sourceIds.length) {
      reconcile(new Map(), new Set(selection().map(row => row.sessionId)));
      fail('');
      setBusy(false);
      return;
    }
    const controller = new AbortController();
    const read = (cursor: string | undefined) =>
      command('import_candidates', { ...candidateQuery(sourceIds, filters), cursor }, controller.signal);
    let reconciledRevision: number | undefined;
    const pages = createPager(async (cursor, first, refresh) => {
      const revision = currentRevision();
      const checkSelection = first || refresh || reconciledRevision !== revision;
      reconciledRevision = undefined;
      setBusy(true);
      setCheckedRevision(undefined);
      const page = await read(cursor);
      controller.signal.throwIfAborted();
      const fresh = new Map(page.items.map(row => [row.sessionId, row]));
      const checked = new Set<string>();
      if (checkSelection) {
        for (const row of selection()) checked.add(row.sessionId);
        const missing = new Set([...checked].filter(id => !fresh.has(id)));
        let next = first ? page.next : page.firstCursor;
        while (missing.size && next !== undefined) {
          if (next === page.cursor) {
            next = page.next;
            continue;
          }
          const other = await read(next);
          controller.signal.throwIfAborted();
          for (const row of other.items) {
            if (missing.delete(row.sessionId)) fresh.set(row.sessionId, row);
          }
          next = other.next;
        }
      }
      reconcile(fresh, checked);
      setPastFirst(!first);
      reconciledRevision = revision;
      setCheckedRevision(revision);
      return page;
    }, page => {
      setRows(page.items);
      setHasNext(page.next !== undefined);
      fail('');
      setBusy(false);
    });
    const start = () => {
      pager.current = pages;
      void pages.more().catch(error => {
        if (!controller.signal.aborted) { fail(messageOf(error)); setBusy(false); }
      });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (filters.query === lastQuery.current) start();
    else {
      setBusy(true);
      timer = setTimeout(() => { lastQuery.current = filters.query; start(); }, 180);
    }
    return () => { controller.abort(); clearTimeout(timer); pages.cancel(); pager.current = undefined; };
  }, [sourceIds, filters, restart, cancelled, fail]);

  useEffect(() => {
    if (!changes) return;
    const timer = setTimeout(() => {
      void pager.current?.refresh().catch(error => { fail(messageOf(error)); setBusy(false); });
    }, 0);
    return () => clearTimeout(timer);
  }, [changes, fail]);

  return {
    selected, setSelected, note, leaveOut, historyReady: checkedRevision === changes && !busy && !cancelled,
    sources: sourceIds === undefined ? [] : sources, sourceIds: sourceIds ?? [], setSourceIds: chooseSources, filters, setFilters, rows, busy, hasNext, pastFirst, cancelled,
    next: () => { void pager.current?.more().catch(error => { fail(messageOf(error)); setBusy(false); }); },
    first: () => setRestart(value => value + 1),
    cancel: () => { pager.current?.cancel(); setCancelled(true); setBusy(false); },
    refresh: () => { setCancelled(false); updatePlaces(value => value + 1); },
  };
}
