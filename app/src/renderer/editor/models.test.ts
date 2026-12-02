import { describe, expect, it, vi } from 'vitest';
import { createModelRegistry, ModelLimitError } from './models';

interface FakeModel {
  readonly uri: string;
  readonly text: string;
  readonly language: string;
  disposed: boolean;
}

function rig(max = 3) {
  const created: FakeModel[] = [];
  const registry = createModelRegistry<FakeModel>(
    {
      create: (uri, text, language) => {
        const model = { uri, text, language, disposed: false };
        created.push(model);
        return model;
      },
      dispose: (model) => {
        model.disposed = true;
      },
    },
    () => max,
  );
  return { registry, created };
}

const text = { text: 'a', language: 'typescript' };

describe('the model registry', () => {
  it('gives two holders of one URI the same model and disposes it when the last holder releases it', () => {
    const { registry, created } = rig();
    const first = registry.acquire('agide-file:/a', text);
    const second = registry.acquire('agide-file:/a', { text: 'other', language: 'markdown' });
    expect(second.model, 'the same model').toBe(first.model);
    expect([first.created, second.created], 'only the first call creates').toEqual([true, false]);
    expect(first.model.text, 'a shared model keeps the text of its first holder').toBe('a');
    first.holder.release();
    expect(created[0]?.disposed, 'one holder is left').toBe(false);
    second.holder.release();
    expect(created[0]?.disposed, 'the last release disposes').toBe(true);
    expect(registry.has('agide-file:/a'), 'the URI is free again').toBe(false);
  });

  it('counts a second release of one holder once', () => {
    const { registry, created } = rig();
    const first = registry.acquire('agide-file:/a', text);
    const second = registry.acquire('agide-file:/a', text);
    first.holder.release();
    first.holder.release();
    expect(created[0]?.disposed, 'the second holder still holds it').toBe(false);
    second.holder.release();
    expect(created[0]?.disposed, 'released by the last holder').toBe(true);
  });

  it('creates a new model for a URI whose model was disposed', () => {
    const { registry, created } = rig();
    registry.acquire('agide-file:/a', text).holder.release();
    const again = registry.acquire('agide-file:/a', text);
    expect(again.created, 'created again').toBe(true);
    expect(created, 'two models over time').toHaveLength(2);
  });

  it('refuses a new URI at the cap and takes it once a model is released', () => {
    const { registry } = rig(2);
    const a = registry.acquire('agide-file:/a', text);
    registry.acquire('agide-file:/b', text);
    expect(() => registry.acquire('agide-file:/c', text), 'the third URI at a cap of two').toThrow(ModelLimitError);
    expect(registry.acquire('agide-file:/b', text).created, 'a URI that is already held is not new').toBe(false);
    a.holder.release();
    expect(registry.acquire('agide-file:/c', text).created, 'room after a release').toBe(true);
  });

  it('names the limit and a code in the error', () => {
    const { registry } = rig(1);
    registry.acquire('agide-file:/a', text);
    try {
      registry.acquire('agide-file:/b', text);
      expect.unreachable('the cap must refuse');
    } catch (error) {
      expect(error, 'the error class').toBeInstanceOf(ModelLimitError);
      expect((error as ModelLimitError).code, 'the code').toBe('model_limit');
      expect((error as Error).message, 'the message says why').toContain('Too many editors');
    }
  });

  it('stays at the same size over many open and release cycles', () => {
    const { registry, created } = rig(5);
    for (let cycle = 0; cycle < 50; cycle += 1) {
      const leases = Array.from({ length: 5 }, (_, index) => registry.acquire(`agide-file:/f${String(index)}`, text));
      for (const lease of leases) lease.holder.release();
    }
    expect(registry.size(), 'no model is left').toBe(0);
    expect(created.every((model) => model.disposed), 'every model was disposed').toBe(true);
  });

  it('tells a listener when a slot is free again: after a model is disposed, not while a shared model still has a holder, and not after the listener leaves', () => {
    const { registry } = rig(2);
    const freed = vi.fn();
    const stop = registry.onRelease(freed);
    const first = registry.acquire('agide-file:/a', text);
    const second = registry.acquire('agide-file:/a', text);
    first.holder.release();
    expect(freed, 'a holder is left').not.toHaveBeenCalled();
    second.holder.release();
    expect(freed, 'the model went').toHaveBeenCalledTimes(1);
    stop();
    registry.acquire('agide-file:/b', text).holder.release();
    expect(freed, 'a listener that left hears nothing').toHaveBeenCalledTimes(1);
  });

  it('tells the listener after the slot is free, so a retry from the callback finds room', () => {
    const { registry } = rig(1);
    const held = registry.acquire('agide-file:/a', text);
    let retried: boolean | undefined;
    registry.onRelease(() => void (retried = registry.acquire('agide-file:/b', text).created));
    held.holder.release();
    expect(retried, 'the retry took the slot').toBe(true);
  });

  it('checks the room for several URIs before anything is taken: URIs that are held count for nothing, new ones count each', () => {
    const { registry, created } = rig(3);
    registry.acquire('agide-file:/a', text);
    expect(() => registry.assertRoom(['agide-file:/a', 'agide-file:/b', 'agide-file:/c']), 'two new URIs fit beside the held one').not.toThrow();
    expect(() => registry.assertRoom(['agide-file:/b', 'agide-file:/c', 'agide-file:/d']), 'three new URIs do not').toThrow(ModelLimitError);
    expect(() => registry.assertRoom(['agide-file:/b', 'agide-file:/b']), 'a URI named twice counts once').not.toThrow();
    expect([registry.size(), created.length], 'the check takes and creates nothing').toEqual([1, 1]);
  });
});
