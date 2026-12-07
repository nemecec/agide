import { describe, expect, it } from 'vitest';
import { canSkip, findStep, isStepId, stepSummary } from './setupModel';
import { step } from './setupFake.setup';

describe('setup step model', () => {
  it('knows the step ids and nothing else', () => {
    expect(isStepId('github'), 'a step').toBe(true);
    expect(isStepId('profile'), 'not a step').toBe(false);
  });

  it('gives each step a sentence of what it does', () => {
    expect(stepSummary('login'), 'login').toContain('sign in to Claude');
    expect(stepSummary('ssh'), 'ssh').toContain('ssh agent socket');
  });

  it('finds a step in a status', () => {
    const steps = [step('login'), step('git')];
    expect(findStep(steps, 'git')?.id, 'found').toBe('git');
    expect(findStep(steps, 'ssh'), 'absent').toBeUndefined();
    expect(findStep(undefined, 'git'), 'no status yet').toBeUndefined();
  });

  it('offers Skip only for an open step that has an open reminder', () => {
    expect(canSkip(step('git')), 'open with a reminder').toBe(true);
    expect(canSkip(step('git', { state: 'done' })), 'done').toBe(false);
    expect(canSkip(step('git', { state: 'skipped' })), 'already skipped').toBe(false);
    expect(canSkip(step('git', { itemId: undefined })), 'no reminder').toBe(false);
  });
});
