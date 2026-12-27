import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type { Outcome } from './reviewApi';

export type Query<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  /** `failure` is the reason why the last reload could not replace the value; only a query with `keep` has it. */
  | { readonly status: 'ready'; readonly value: T; readonly failure?: string };

export interface QueryOptions {
  /** A failed reload keeps the value on screen with the reason beside it, so what the user has open or typed in the view stays. */
  readonly keep?: boolean;
}

const REFRESH_DELAY_MS = 30;

/**
 * Loads `fetch` once the key is set and again after every review event (a change, a seen mark, a thread or a base job); an older answer never replaces a newer
 * one. While it reloads the previous value stays on screen, so the view does not flash. A reload that fails replaces the value with the
 * error, unless `keep` is set. A null key loads nothing.
 */
export function useReviewQuery<T>(key: string | null, fetch: () => Promise<Outcome<T>>, { keep = false }: QueryOptions = {}): Query<T> & { readonly reload: () => Promise<void> } {
  const [state, setState] = useState<Query<T>>({ status: 'loading' });
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fetchRef = useRef(fetch);
  fetchRef.current = fetch;

  const load = useCallback(async () => {
    const mine = ++latest.current;
    const result = await fetchRef.current();
    if (mine !== latest.current) return;
    setState((shown) => {
      if (result.ok) return { status: 'ready', value: result.value };
      const { message } = result.failure;
      return keep && shown.status === 'ready' ? { ...shown, failure: message } : { status: 'error', message };
    });
  }, [keep]);

  const reload = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), REFRESH_DELAY_MS);
  }, [load]);

  useEffect(() => {
    if (key === null) return undefined;
    setState({ status: 'loading' });
    void load();
    const off = api().subscribe((event) => {
      if (event.type === 'review.changed' || event.type === 'review.seen' || event.type === 'review.thread' || event.type === 'review.base_changed') reload();
    });
    return () => {
      latest.current += 1;
      clearTimeout(timer.current);
      off();
    };
  }, [key, load, reload]);

  return { ...state, reload: load };
}
