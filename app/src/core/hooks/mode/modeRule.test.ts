import { describe, expect, it } from 'vitest';
import { MODE_ORDER } from '../../permissions/modes';
import { MODE_RANK, type PermissionMode } from '../../session/types';
import { decideMode, reportedModeOf } from './modeRule';

const pairs: [PermissionMode, PermissionMode][] = MODE_ORDER.flatMap((reported) => MODE_ORDER.map((launch): [PermissionMode, PermissionMode] => [reported, launch]));

describe('the mode rule', () => {
  it.each(pairs)('a report of %s in a session launched with %s', (reported, launch) => {
    const decision = decideMode(reported, launch);
    const looser = MODE_RANK[reported] > MODE_RANK[launch];
    expect(decision.looser, 'looser exactly when the rank is above the launch rank').toBe(looser);
    expect(decision.store, 'stored exactly when the rank is at or below the launch rank').toBe(!looser);
    expect(decision.alert, 'an alert exactly for a bypass the launch did not have').toBe(reported === 'bypassPermissions' && launch !== 'bypassPermissions');
  });

  it('keeps the order plan, default, acceptEdits, auto, bypassPermissions', () => {
    expect(decideMode('acceptEdits', 'default'), 'acceptEdits is looser than default').toEqual({ store: false, looser: true, alert: false });
    expect(decideMode('plan', 'auto'), 'plan is stricter than auto').toEqual({ store: true, looser: false, alert: false });
    expect(decideMode('bypassPermissions', 'auto'), 'bypass from auto alerts').toEqual({ store: false, looser: true, alert: true });
    expect(decideMode('bypassPermissions', 'bypassPermissions'), 'bypass at a bypass launch is stored and quiet').toEqual({ store: true, looser: false, alert: false });
  });
});

describe('the reported mode of a payload', () => {
  it('reads a known permission_mode', () => {
    expect(reportedModeOf({ permission_mode: 'acceptEdits' }), 'a mode of the app').toBe('acceptEdits');
  });

  it.each([['an unknown value', 'yolo'], ['a prototype key', 'constructor'], ['a number', 3], ['nothing', undefined]])('ignores %s', (_name, value) => {
    expect(reportedModeOf({ permission_mode: value }), 'no mode').toBeUndefined();
  });
});
