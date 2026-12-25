import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { candidateRefusal, directoryRefusal, directoryRule, type DirectoryRule } from './directoryRule';
import type { ImportCandidate } from './types';

let base: string;
let appRoot: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'directory-rule-')));
  appRoot = join(base, 'home/app-data');
  mkdirSync(join(appRoot, 'work'), { recursive: true });
  mkdirSync(join(base, 'beside'));
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe('the directory rule of a target', () => {
  it('refuses a directory above the app data only with a sandbox, and one inside it always', () => {
    const answers = (confined: boolean) => ['home', 'home/app-data/work', 'beside'].map(name => directoryRule(appRoot, confined)(join(base, name)));
    expect(answers(true), 'with a sandbox').toEqual(['holds', 'inside', undefined]);
    expect(answers(false), 'without a sandbox').toEqual([undefined, 'inside', undefined]);
  });

  it('keeps its answer per directory, and the rule of the next command reads the disk again', () => {
    const link = join(base, 'link');
    symlinkSync(join(base, 'beside'), link);
    const rule = directoryRule(appRoot, true);
    expect(rule(link), 'a link beside the app data').toBeUndefined();
    unlinkSync(link);
    symlinkSync(join(appRoot, 'work'), link);
    expect(rule(link), 'the kept answer').toBeUndefined();
    expect(rule(join(appRoot, 'work')), 'another directory').toBe('inside');
    expect(directoryRule(appRoot, true)(link), 'the answer of the next command').toBe('inside');
  });
});

describe('the refusal of a session', () => {
  const rule = (answers: Record<string, ReturnType<DirectoryRule>>) => vi.fn<DirectoryRule>(cwd => answers[cwd]);

  it.each([
    ['holds', undefined, 'folder_refused'], [undefined, 'holds', 'folder_refused'],
    ['inside', undefined, 'folder_in_app_data'], [undefined, 'inside', 'folder_in_app_data'],
    ['holds', 'inside', 'folder_in_app_data'], ['inside', 'holds', 'folder_in_app_data'],
    [undefined, undefined, undefined],
  ] as const)('with the recorded directory %s and the real one %s is %s', (recorded, real, refusal) => {
    expect(directoryRefusal(rule({ '/recorded': recorded, '/real': real }), '/recorded', '/real')).toBe(refusal);
  });

  const candidate = (patch: Partial<ImportCandidate>) => ({ cwd: '/real', recordedCwd: '/recorded', cwdExists: true, ...patch }) as ImportCandidate;

  it.each([
    ['does not exist at the scan', { cwdExists: false }, '/real'],
    ['has no real path after the scan', {}, undefined],
  ] as const)('is a gone directory when it %s, and the rule is not asked', (_name, patch, real) => {
    const ask = rule({});
    expect(candidateRefusal({ realpath: () => real }, candidate(patch), ask), 'refusal').toBe('folder_gone');
    expect(ask, 'questions to the rule').not.toHaveBeenCalled();
  });

  it('asks the rule for the recorded directory and for the place that it resolves to', () => {
    const ask = rule({ '/moved': 'inside' });
    expect(candidateRefusal({ realpath: () => '/moved' }, candidate({}), ask), 'refusal').toBe('folder_in_app_data');
    expect(ask.mock.calls.flat(), 'directories that the rule judges').toEqual(['/recorded', '/moved']);
  });
});
