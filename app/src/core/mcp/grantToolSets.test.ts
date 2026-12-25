import { describe, expect, it } from 'vitest';
import { GrantStore } from './grants';

describe('grant tool sets', () => {
  it('gives a grant the default set unless one is declared or passed', () => {
    const grants = new GrantStore();
    const token = grants.issue('s1', 'f1');
    expect(grants.authenticate('s1', token)?.toolSet, 'no declaration').toBe('default');
    const reviewerToken = grants.issue('s2', 'f1', [], 'reviewer');
    expect(grants.authenticate('s2', reviewerToken)?.toolSet, 'passed at issue').toBe('reviewer');
  });

  it('keeps a declared tool set across the grants every launch issues, and changes a grant that exists', () => {
    const grants = new GrantStore();
    grants.declareToolSet('s1', 'reviewer');
    const first = grants.issue('s1', 'f1');
    expect(grants.authenticate('s1', first)?.toolSet, 'the grant issued after the declaration').toBe('reviewer');
    const second = grants.issue('s1', 'f1');
    expect(grants.authenticate('s1', second)?.toolSet, 'a later launch of the same session').toBe('reviewer');
    grants.declareToolSet('s1', 'worker');
    expect(grants.authenticate('s1', second)?.toolSet, 'an existing grant takes the new set at once').toBe('worker');
  });

  it('forgets the declaration on revoke', () => {
    const grants = new GrantStore();
    grants.declareToolSet('s1', 'reviewer');
    grants.revoke('s1');
    const token = grants.issue('s1', 'f1');
    expect(grants.authenticate('s1', token)?.toolSet, 'a revoked session starts again with the default set').toBe('default');
  });

  it('does not authenticate the token of another session', () => {
    const grants = new GrantStore();
    const mine = grants.issue('s1', 'f1', [], 'reviewer');
    grants.issue('s2', 'f1', [], 'reviewer');
    expect(grants.authenticate('s2', mine), 'the token of s1 on s2').toBeUndefined();
  });
});

describe('the grant rules of the app', () => {
  const required = (sessionId: string) => (sessionId === 's1' ? ('assistant' as const) : undefined);

  it('gives a session the required set at every launch, without a declaration and after a revoke', () => {
    const grants = new GrantStore({ requiredToolSet: required });
    expect(grants.authenticate('s1', grants.issue('s1', 'f1'))?.toolSet, 'the first grant').toBe('assistant');
    grants.revoke('s1');
    expect(grants.authenticate('s1', grants.issue('s1', 'f1'))?.toolSet, 'the grant after a revoke').toBe('assistant');
  });

  it('prefers the required set over an earlier declaration of another one', () => {
    let known = false;
    const grants = new GrantStore({ requiredToolSet: () => (known ? 'assistant' : undefined) });
    grants.declareToolSet('s1', 'worker');
    known = true;
    expect(grants.authenticate('s1', grants.issue('s1', 'f1'))?.toolSet, 'the set of the grant').toBe('assistant');
  });

  it('refuses another set at issue and at a declaration, and leaves the grant as it is', () => {
    const grants = new GrantStore({ requiredToolSet: required });
    const token = grants.issue('s1', 'f1');
    expect(() => grants.issue('s1', 'f2', [], 'default'), 'another set at issue').toThrow(/tool set/);
    expect(() => grants.declareToolSet('s1', 'worker'), 'another set declared').toThrow(/tool set/);
    expect(grants.authenticate('s1', token), 'the earlier grant').toEqual({ folderId: 'f1', toolSet: 'assistant' });
  });

  it.each([undefined, { requiredToolSet: required }])('refuses the assistant set for an ordinary session and preserves its grant with options %j', (options) => {
    const grants = new GrantStore(options);
    grants.declareToolSet('s2', 'worker');
    const token = grants.issue('s2', 'f1', ['local']);
    expect(() => grants.issue('s2', 'f2', [], 'assistant'), 'assistant set at issue').toThrow(Error);
    expect(grants.authenticate('s2', token), 'the grant after refused issue').toEqual({ folderId: 'f1', toolSet: 'worker' });
    expect(grants.hostHeaders('s2'), 'the original host headers').toEqual(['local']);
    expect(() => grants.declareToolSet('s2', 'assistant'), 'assistant set at declaration').toThrow(Error);
    expect(grants.authenticate('s2', token), 'the grant after refused declaration').toEqual({ folderId: 'f1', toolSet: 'worker' });
    expect(grants.authenticate('s2', grants.issue('s2', 'f1'))?.toolSet, 'the original declaration on the next grant').toBe('worker');
    expect(() => grants.declareToolSet('new', 'assistant'), 'a declaration before a grant').toThrow(Error);
    expect(grants.authenticate('new', grants.issue('new', 'f1'))?.toolSet, 'no assistant declaration was stored').toBe('default');
  });

  it('takes the required set when a caller names it', () => {
    const grants = new GrantStore({ requiredToolSet: required });
    expect(() => grants.declareToolSet('s1', 'assistant'), 'the same set declared').not.toThrow();
    expect(grants.authenticate('s1', grants.issue('s1', 'f1', [], 'assistant'))?.toolSet, 'the same set at issue').toBe('assistant');
  });

  it('refuses a grant and a rescope into a refused folder, and leaves the grant as it is', () => {
    const grants = new GrantStore({ folderRefused: (sessionId, folderId) => sessionId === 's2' && folderId === 'closed' });
    const token = grants.issue('s2', 'f1');
    expect(() => grants.issue('s2', 'closed'), 'a grant in the folder').toThrow(/no grant/);
    expect(() => grants.rescope('s2', 'closed'), 'a move of the grant into the folder').toThrow(/no grant/);
    expect(grants.authenticate('s2', token), 'the earlier grant').toEqual({ folderId: 'f1', toolSet: 'default' });
    expect(() => grants.issue('s1', 'closed'), 'a session the rule passes').not.toThrow();
  });

  it('changes nothing for a session that no rule names', () => {
    const grants = new GrantStore({ requiredToolSet: required, folderRefused: () => false });
    grants.declareToolSet('s2', 'worker');
    const token = grants.issue('s2', 'f1');
    expect(grants.authenticate('s2', token), 'the declared set').toEqual({ folderId: 'f1', toolSet: 'worker' });
    grants.rescope('s2', 'f2');
    expect(grants.authenticate('s2', token)?.folderId, 'the folder after a rescope').toBe('f2');
    expect(grants.authenticate('s2', grants.issue('s2', 'f1', [], 'reviewer'))?.toolSet, 'an explicit set').toBe('reviewer');
  });
});
