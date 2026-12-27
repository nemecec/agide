import type { CleanupMatch } from '../proposals/types';
import { DAY_MS, type CleanupScope, type JanitorRule } from './types';
export type AutomaticCardReason = 'ignored' | 'startup' | 'live-view' | 'rejected';
export function automaticCardReason(rule: CleanupScope, match: CleanupMatch, startedAt: number, view: 'live-view' | undefined, rejected = false): AutomaticCardReason | undefined {
  if (rejected) return 'rejected';
  if (!Number.isFinite(Date.parse(match.since)) || !Number.isFinite(startedAt)) return 'startup';
  if ((match.worktree?.ignored.length ?? 0) > 0) return 'ignored';
  if (Date.parse(match.since) + rule.afterDays * DAY_MS <= startedAt) return 'startup';
  return view;
}
export function sameAutomaticRule(expected: JanitorRule, revision: number, current: JanitorRule | undefined, currentRevision: number | undefined): boolean {
  return current !== undefined && current.enabled && current.approval === 'always' && currentRevision === revision && current.subject === expected.subject && current.folderId === expected.folderId && current.afterDays === expected.afterDays;
}
