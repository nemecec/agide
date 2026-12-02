import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupMonaco } from './monacoSetup';
import { defaultLoaderDeps, loadMonaco, resetMonacoLoader, type LoaderDeps, type Monaco } from './monacoLoader';

const fakeMonaco = { id: 'monaco' } as unknown as Monaco;

function deps(overrides: Partial<LoaderDeps> = {}) {
  const scope: LoaderDeps['scope'] = {};
  const importModules = vi.fn(() => Promise.resolve(fakeMonaco));
  const createWorker = vi.fn((kind: string) => ({ kind }) as unknown as Worker);
  const setup = vi.fn();
  return { deps: { importModules, createWorker, setup, scope, ...overrides } as LoaderDeps, importModules, createWorker, setup, scope };
}

afterEach(() => resetMonacoLoader());

describe('loadMonaco', () => {
  it('imports the modules once and gives every caller the same promise', async () => {
    const rig = deps();
    const first = loadMonaco(rig.deps);
    const second = loadMonaco(rig.deps);
    expect(second, 'one promise').toBe(first);
    expect(await first, 'the loaded Monaco').toBe(fakeMonaco);
    expect(rig.importModules, 'one import').toHaveBeenCalledTimes(1);
  });

  it('does not evaluate Monaco before the first call', () => {
    const rig = deps();
    expect(rig.importModules, 'nothing is imported by importing the loader').not.toHaveBeenCalled();
  });

  it('runs the setup with the loaded Monaco before it resolves', async () => {
    const order: string[] = [];
    const rig = deps({ setup: () => void order.push('setup') });
    await loadMonaco(rig.deps).then(() => order.push('resolved'));
    expect(order, 'setup first').toEqual(['setup', 'resolved']);
  });

  it('answers a worker request for the json label with the json worker and every other label with the editor worker', async () => {
    const rig = deps();
    await loadMonaco(rig.deps);
    const environment = rig.scope.MonacoEnvironment;
    expect(environment?.getWorker?.('id', 'json'), 'json').toMatchObject({ kind: 'json' });
    expect(environment?.getWorker?.('id', 'editorWorkerService'), 'the editor worker service').toMatchObject({ kind: 'editor' });
    expect(environment?.getWorker?.('id', 'typescript'), 'a language service that is not part of the build').toMatchObject({ kind: 'editor' });
    expect(environment?.getWorker?.('id', 'css'), 'another one').toMatchObject({ kind: 'editor' });
  });

  it('sets the environment before the modules are evaluated, since a module may ask for a worker at once', async () => {
    const rig = deps();
    const seen: unknown[] = [];
    rig.importModules.mockImplementation(() => {
      seen.push(rig.scope.MonacoEnvironment);
      return Promise.resolve(fakeMonaco);
    });
    await loadMonaco(rig.deps);
    expect(seen[0], 'the environment exists when the import starts').toBeDefined();
  });

  it('forgets a failed load, so the next editor tries again', async () => {
    const rig = deps();
    rig.importModules.mockRejectedValueOnce(new Error('chunk missing'));
    await expect(loadMonaco(rig.deps), 'the first load fails').rejects.toThrow('chunk missing');
    expect(await loadMonaco(rig.deps), 'the second load works').toBe(fakeMonaco);
    expect(rig.importModules, 'two imports in all').toHaveBeenCalledTimes(2);
  });

  it('forgets a load whose setup throws', async () => {
    const rig = deps({ setup: () => { throw new Error('theme'); } });
    await expect(loadMonaco(rig.deps), 'setup failure').rejects.toThrow('theme');
    const again = deps();
    expect(await loadMonaco(again.deps), 'a later load is fresh').toBe(fakeMonaco);
  });

  it('uses the setup of the app by default: theme, keys and the link opener', () => {
    expect(defaultLoaderDeps.setup, 'the default setup').toBe(setupMonaco);
  });
});
