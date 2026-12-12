// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { invokeWithSignal } from './api';
import { installFakeApi } from './testing/fakeApi';

it('sends a fresh id for each request and stops listening when it settles', async () => {
  const fake = installFakeApi({ import_sources: { sources: [] } });
  const cancel = vi.spyOn(window.api, 'cancel');
  const controller = new AbortController();
  await invokeWithSignal('import_sources', {}, controller.signal);
  await invokeWithSignal('import_sources', {}, controller.signal);
  const ids = fake.invoke.mock.calls.map(call => call[2]);
  expect(ids).toEqual([expect.any(String), expect.any(String)]);
  expect(new Set(ids).size).toBe(2);
  controller.abort();
  expect(cancel).not.toHaveBeenCalled();
  await expect(invokeWithSignal('import_sources', {}, controller.signal)).rejects.toThrow();
  expect(fake.invoke).toHaveBeenCalledTimes(2);
});
