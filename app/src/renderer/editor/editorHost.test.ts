// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EDITOR_SETTINGS } from '../../core/editor/settings';
import { render, renderHook, type HookRender, type Rendered } from '../testing/render';

const loader = vi.hoisted(() => ({ loadMonaco: vi.fn(), settings: vi.fn() }));
vi.mock('./monacoLoader', () => ({ loadMonaco: loader.loadMonaco }));
vi.mock('./editorSettings', () => ({ loadEditorSettings: loader.settings }));

const { loadEditorHost, resetEditorHost, useEditorHost } = await import('./editorHost');

const createdModels: { uri: string; text: string; language: string; disposed: boolean }[] = [];
const fakeMonaco = {
  Uri: { parse: (value: string) => `parsed:${value}` },
  editor: {
    createModel: (text: string, language: string, uri: string) => {
      const model = { uri, text, language, disposed: false, dispose: () => void (model.disposed = true) };
      createdModels.push(model);
      return model;
    },
  },
};

beforeEach(() => {
  createdModels.length = 0;
  resetEditorHost();
  loader.loadMonaco.mockReset().mockResolvedValue(fakeMonaco);
  loader.settings.mockReset().mockResolvedValue({ ...DEFAULT_EDITOR_SETTINGS, maxModels: 2 });
});

describe('loadEditorHost', () => {
  it('loads Monaco and the settings once and builds the model registry over them', async () => {
    const [first, second] = await Promise.all([loadEditorHost(), loadEditorHost()]);
    expect(second, 'one host').toBe(first);
    expect(loader.loadMonaco, 'Monaco loaded once').toHaveBeenCalledTimes(1);
    expect(first.settings.maxModels, 'the cap of the settings').toBe(2);
    const lease = first.models.acquire('agide-file:/a', { text: 'x', language: 'plaintext' });
    expect(createdModels[0], 'a model named by the parsed URI').toMatchObject({ uri: 'parsed:agide-file:/a', text: 'x', language: 'plaintext' });
    lease.holder.release();
    expect(createdModels[0]?.disposed, 'disposed with the last holder').toBe(true);
  });

  it('refuses a model above the cap of the settings', async () => {
    const host = await loadEditorHost();
    host.models.acquire('agide-file:/a', { text: '', language: 'plaintext' });
    host.models.acquire('agide-file:/b', { text: '', language: 'plaintext' });
    expect(() => host.models.acquire('agide-file:/c', { text: '', language: 'plaintext' }), 'the third model').toThrow('Too many editors');
  });

  it('forgets a failed load so that the next editor tries again', async () => {
    loader.loadMonaco.mockRejectedValueOnce(new Error('chunk missing'));
    await expect(loadEditorHost(), 'the first load').rejects.toThrow('chunk missing');
    await expect(loadEditorHost(), 'the second load').resolves.toMatchObject({ settings: { maxModels: 2 } });
  });
});

describe('useEditorHost', () => {
  let hook: HookRender<ReturnType<typeof useEditorHost>> | undefined;
  let rendered: Rendered | undefined;
  afterEach(async () => {
    await hook?.unmount();
    await rendered?.unmount();
    hook = undefined;
    rendered = undefined;
  });

  it('gives the host once it has loaded', async () => {
    hook = await renderHook(() => useEditorHost());
    expect(hook.current().error, 'no error').toBeUndefined();
    expect(hook.current().host?.settings.maxModels, 'the host').toBe(2);
  });

  it('gives the message of a failed load', async () => {
    loader.loadMonaco.mockRejectedValue(new Error('chunk missing'));
    hook = await renderHook(() => useEditorHost());
    expect(hook.current(), 'the error and no host').toEqual({ host: undefined, error: 'chunk missing' });
  });

  it('gives the text of a thrown value that is not an error', async () => {
    loader.loadMonaco.mockRejectedValue('plain text');
    hook = await renderHook(() => useEditorHost());
    expect(hook.current().error, 'the string').toBe('plain text');
  });

  it('does not set state after the component is gone', async () => {
    let finish: (value: unknown) => void = () => undefined;
    loader.loadMonaco.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const Probe = () => {
      useEditorHost();
      return null;
    };
    rendered = await render(createElement(Probe));
    await rendered.unmount();
    rendered = undefined;
    finish(fakeMonaco);
    await Promise.resolve();
    expect(loader.loadMonaco, 'the load was started').toHaveBeenCalledTimes(1);
  });
});
