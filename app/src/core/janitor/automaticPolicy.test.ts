import { expect, it } from 'vitest';
import { automaticCardReason, sameAutomaticRule } from './automaticPolicy';
import { DAY_MS, type JanitorRule } from './types';
import type { CleanupMatch } from '../proposals/types';
const rule: JanitorRule = { id: 'r', subject: 'agent-tab', folderId: null, afterDays: 1, approval: 'always', enabled: true, createdBy: 'user', createdAt: '2026-01-01', rank: 0 };
const match: CleanupMatch = { nodeId: 'n', removes: ['n'], since: '2026-01-02T00:00:00Z' };
it('requires cards for backlog on every startup, ignored entries anywhere, and live views', () => {
 const start = Date.parse(match.since);
 expect(automaticCardReason(rule, match, start, undefined), 'later eligibility automatic').toBeUndefined();
 expect(automaticCardReason(rule, match, start + DAY_MS, undefined), 'boundary backlog asks').toBe('startup');
 expect(automaticCardReason(rule, match, start + DAY_MS + 1, undefined), 'short restart asks again').toBe('startup');
 expect(automaticCardReason(rule, match, start, 'live-view'), 'open view asks').toBe('live-view');
 expect(automaticCardReason(rule, { ...match, since: 'bad' }, start, undefined), 'invalid date fails closed').toBe('startup');
 expect(automaticCardReason(rule, { ...match, worktree: { identity: 'i', path: 'p', branch: 'b', deletesBranch: false, listedAt: match.since, ignored: Array.from({ length: 21 }, (_, i) => String(i)) } }, start, undefined), 'all ignored entries count').toBe('ignored');
});
it('requires current scope, mode, enabled state and exact revision', () => {
 expect(sameAutomaticRule(rule, 0, rule, 0), 'same grant passes').toBe(true);
 for (const current of [undefined, { ...rule, enabled: false }, { ...rule, approval: 'ask' as const }, { ...rule, folderId: 'changed' }, { ...rule, afterDays: 2 }, { ...rule, subject: 'ended-session' as const }]) expect(sameAutomaticRule(rule, 0, current, 0), 'changed authority fails').toBe(false);
 expect(sameAutomaticRule(rule, 0, rule, 2), 'edit/revert and off/on fail').toBe(false);
});
