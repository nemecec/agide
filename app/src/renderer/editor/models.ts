/**
 * The model registry (0047 section 5.2): one model per URI with a reference count, disposed when its last holder releases it,
 * and at most `editor.maxModels` alive. Every model has a holder, so a request for a new URI at the cap has nothing to
 * evict and is refused with `ModelLimitError`. The registry knows nothing of Monaco: a backend creates and disposes the models, so the rules are tested without it.
 */
export interface ModelHolder {
  readonly uri: string;
  /** Gives the model up; the last holder to release disposes it. A second call does nothing. */
  release(): void;
}

export interface ModelBackend<M> {
  create(uri: string, text: string, language: string): M;
  dispose(model: M): void;
}

export interface ModelLease<M> {
  readonly model: M;
  readonly holder: ModelHolder;
  /** True when this call created the model; the text and language of a shared model are the first holder's. */
  readonly created: boolean;
}

export interface ModelRegistry<M> {
  acquire(uri: string, init: { readonly text: string; readonly language: string }): ModelLease<M>;
  size(): number;
  has(uri: string): boolean;
  /** Throws `ModelLimitError` when the URIs that are not held yet do not fit under the cap; takes nothing, so a view that needs several models never takes some of them and gives them back. */
  assertRoom(uris: readonly string[]): void;
  /** Calls `listener` each time a model is disposed and its slot is free; returns the function that takes the listener off. */
  onRelease(listener: () => void): () => void;
}

export class ModelLimitError extends Error {
  readonly code = 'model_limit';
  constructor(readonly limit: number) {
    super(`Too many editors are open (${String(limit)} texts at most); close one to open another.`);
  }
}

interface Slot<M> {
  readonly model: M;
  holders: number;
}

export function createModelRegistry<M>(backend: ModelBackend<M>, maxModels: () => number): ModelRegistry<M> {
  const slots = new Map<string, Slot<M>>();
  const listeners = new Set<() => void>();
  return {
    acquire(uri, init) {
      let slot = slots.get(uri);
      const created = slot === undefined;
      if (slot === undefined) {
        if (slots.size >= maxModels()) throw new ModelLimitError(maxModels());
        slot = { model: backend.create(uri, init.text, init.language), holders: 0 };
        slots.set(uri, slot);
      }
      slot.holders += 1;
      const held = slot;
      let released = false;
      const holder: ModelHolder = {
        uri,
        release: () => {
          if (released) return;
          released = true;
          held.holders -= 1;
          if (held.holders > 0) return;
          slots.delete(uri);
          backend.dispose(held.model);
          for (const listener of [...listeners]) listener();
        },
      };
      return { model: held.model, holder, created };
    },
    size: () => slots.size,
    has: (uri) => slots.has(uri),
    assertRoom: (uris) => {
      const fresh = new Set(uris.filter((uri) => !slots.has(uri)));
      if (slots.size + fresh.size > maxModels()) throw new ModelLimitError(maxModels());
    },
    onRelease: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
