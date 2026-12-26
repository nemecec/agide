import { useEffect, useRef, useState } from 'react';
import type { AuditEntry } from '../../../core/assistant/types';
import { api } from '../../api';
import { callCommand } from '../notes/commandCall';
import { coversLoaded, nextLimit, PAGE, reloadedRows } from './activityModel';

export interface AssistantActivity {
  readonly rows: readonly AuditEntry[];
  readonly loaded: boolean;
  readonly more: boolean;
  readonly problem: string | undefined;
  readonly loadOlder: () => Promise<void>;
  readonly refresh: () => Promise<void>;
}
export function useAssistantActivity(): AssistantActivity {
  const [state, setState] = useState({ rows: [] as readonly AuditEntry[], loaded: false, more: false, problem: undefined as string | undefined });
  const controls = useRef({ refresh: async () => {}, loadOlder: async () => {} });
  useEffect(() => {
    let live = true;
    let held: readonly AuditEntry[] = [];
    let tail = Promise.resolve();
    let queuedRefresh: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (older: boolean) => {
      if (!live) return;
      const rows: AuditEntry[] = [];
      let before = older ? held.at(-1)?.auditId : undefined;
      let full = false;
      while (live) {
        const limit = older ? PAGE : nextLimit(rows.length, held.length);
        const answer = await callCommand<AuditEntry[]>('assistant_audit_list', { limit, ...(before === undefined ? {} : { before }) });
        if (!live) return;
        if (!answer.ok) { setState(previous => ({ ...previous, loaded: true, problem: answer.message })); return; }
        const page = Array.isArray(answer.value) ? answer.value : [];
        const known = new Set(rows.map(row => row.auditId));
        const fresh = page.filter(row => !known.has(row.auditId) && !!known.add(row.auditId));
        rows.push(...fresh);
        full = page.length === limit;
        if (older || coversLoaded(rows, held) || !full || fresh.length === 0) break;
        before = rows.at(-1)?.auditId;
      }
      if (!live) return;
      const result = older ? { rows: [...held, ...rows.filter(row => !held.some(old => old.auditId === row.auditId))], cut: false } : reloadedRows(rows, held);
      held = result.rows;
      setState({ rows: held, loaded: true, more: result.cut || full, problem: undefined });
    };
    const refresh = (): Promise<void> => {
      if (queuedRefresh !== undefined) return queuedRefresh;
      const next = tail.then(async () => {
        queuedRefresh = undefined;
        await read(false);
      });
      queuedRefresh = next;
      tail = next;
      return next;
    };
    const loadOlder = (): Promise<void> => { const next = tail.then(() => read(true)); tail = next; return next; };
    controls.current = { refresh, loadOlder };
    void refresh();
    const off = api().subscribe(event => {
      if (event.type !== 'assistant.audit_added') return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 50);
    });
    return () => { live = false; clearTimeout(timer); off(); };
  }, []);
  return { ...state, refresh: () => controls.current.refresh(), loadOlder: () => controls.current.loadOlder() };
}
