// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { OpenProfile } from './OpenProfile';

it('opens an offline profile by id', async () => {
  const fake = installFakeApi({ profile_open: {} });
  const profile = { id: 'target', name: 'Work', colour: '', running: false };
  const fail = vi.fn();
  const view = await render(createElement(OpenProfile, { profile, fail }));
  try {
    expect(view.container.textContent).toBe('Open profile Work');
    await act(async () => view.container.querySelector('button')!.click());
    expect(fake.invoke).toHaveBeenCalledWith('profile_open', { id: 'target' });
    await view.rerender(createElement(OpenProfile, { profile: { ...profile, running: true }, fail }));
    expect(view.container.querySelector('button')).toBeNull();
  } finally { await view.unmount(); }
});
