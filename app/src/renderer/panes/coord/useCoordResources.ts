import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { coordCall, failureText, readResources } from './coordCommands';
import type { PaneResourceView } from './coordModel';

export interface CoordResources {
  readonly resources: readonly PaneResourceView[];
  readonly loaded: boolean;
  /** Why the last read failed; cleared by the next read that succeeds. */
  readonly error: string | undefined;
}

const EMPTY: CoordResources = { resources: [], loaded: false, error: undefined };

/**
 * How often the list is read again without an event. A measurer announces a figure only when it changes, so this keeps the age of
 * an unchanged figure current.
 */
const REFRESH_MS = 30_000;

/** The events after which the user's resource list is read again; a message changes no resource. */
const RELOAD_ON = new Set(['coord.resource_changed', 'coord.lease_changed', 'coord.figure_changed']);

/**
 * One shared copy of the user's resource list for the pane, every lease chip of the tree and the settings section. It is read with
 * the first subscriber, after every lease, resource and figure event and twice a minute, and dropped with the last subscriber. An answer that
 * arrives after a newer read started is ignored, so the list never goes back to an older state.
 */
class CoordFeed {
  private data: CoordResources = EMPTY;
  private readonly listeners = new Set<() => void>();
  private off: (() => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticket = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  readonly snapshot = (): CoordResources => this.data;

  readonly reload = (): Promise<void> => {
    const ticket = ++this.ticket;
    return coordCall('resource_list').then((outcome) => {
      if (ticket !== this.ticket) return;
      const next: CoordResources = outcome.ok ? { resources: readResources(outcome.value), loaded: true, error: undefined } : { ...this.data, loaded: true, error: failureText(outcome) };
      if (JSON.stringify(next) === JSON.stringify(this.data)) return;
      this.data = next;
      this.listeners.forEach((listener) => listener());
    });
  };

  private start(): void {
    void this.reload();
    this.off = api().subscribe((event) => {
      if (RELOAD_ON.has(event.type)) void this.reload();
    });
    this.timer = setInterval(() => void this.reload(), REFRESH_MS);
  }

  private stop(): void {
    this.off?.();
    this.off = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    this.ticket++;
    this.data = EMPTY;
  }
}

const feed = new CoordFeed();

/** The user's resource list, shared by every view of the window. */
export function useCoordResources(): CoordResources {
  return useSyncExternalStore(feed.subscribe, feed.snapshot);
}

/** Reads the resource list again now, after a change the user made. */
export const reloadCoordResources = (): Promise<void> => feed.reload();

/** The time now, moved on every `intervalMs`, so ages and expiries stay current between events. */
export function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
