import { useEffect, useRef } from 'react';
import type { VisibleRanges } from '../../editor/types';
import { hunkShare, type HunkGeometry } from './diffModel';
import type { DwellRule } from './visibleDwell';

export interface DwellTarget {
  readonly key: string;
  readonly geometry: HunkGeometry;
  readonly seen: boolean;
}

export interface VisibleDwellOptions {
  /** False when the changeset takes no decisions. */
  readonly enabled: boolean;
  readonly targets: readonly DwellTarget[];
  /** What the editors show now; undefined until the diff has been laid out. */
  readonly visible: VisibleRanges | undefined;
  readonly sideBySide: boolean;
  /** The rule for a hunk with this many changed lines (`dwellRule` of `visibleDwell.ts`). */
  readonly rule: (changedLines: number) => DwellRule;
  onSeen(key: string): void;
}

const canCount = (): boolean => document.hasFocus() && document.visibilityState === 'visible';

/**
 * Calls `onSeen` for a hunk once the share of its lines in the visible ranges of the editors has reached the rule's ratio for the
 * rule's time, in a focused window and a visible document (0047 section 5.7). Scrolling it out of view, losing the focus or hiding
 * the document stops the count. A hunk is reported once.
 */
export function useVisibleDwell(options: VisibleDwellOptions): void {
  const latest = useRef(options);
  latest.current = options;
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const reported = useRef(new Set<string>());

  const evaluate = (): void => {
    const { enabled, targets, visible, sideBySide, rule } = latest.current;
    const wanted = new Map<string, number>();
    if (enabled && visible !== undefined && canCount()) {
      for (const target of targets) {
        if (target.seen) {
          reported.current.delete(target.key);
          continue;
        }
        if (reported.current.has(target.key)) continue;
        const needed = rule(target.geometry.changed);
        if (hunkShare(target.geometry, visible, sideBySide) >= needed.ratio) wanted.set(target.key, needed.ms);
      }
    }
    for (const [key, timer] of timers.current) {
      if (wanted.has(key)) continue;
      clearTimeout(timer);
      timers.current.delete(key);
    }
    for (const [key, ms] of wanted) {
      if (timers.current.has(key)) continue;
      timers.current.set(
        key,
        setTimeout(() => {
          timers.current.delete(key);
          reported.current.add(key);
          latest.current.onSeen(key);
        }, ms),
      );
    }
  };

  useEffect(evaluate, [options.enabled, options.targets, options.visible, options.sideBySide]);

  useEffect(() => {
    const live = timers.current;
    document.addEventListener('visibilitychange', evaluate);
    window.addEventListener('focus', evaluate);
    window.addEventListener('blur', evaluate);
    return () => {
      document.removeEventListener('visibilitychange', evaluate);
      window.removeEventListener('focus', evaluate);
      window.removeEventListener('blur', evaluate);
      for (const timer of live.values()) clearTimeout(timer);
      live.clear();
    };
  }, []);
}
