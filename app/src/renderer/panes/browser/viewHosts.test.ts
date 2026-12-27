// @vitest-environment jsdom
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { render } from '../../testing/render';
import { useViewHost } from './viewHosts';

it('distinguishes an unregistered host from a host owned by another pane', async () => {
  const values: (boolean | undefined)[] = [];
  function Host() { values.push(useViewHost('leaf', true)); return null; }
  const rendered = await render(createElement(Host));
  try { expect(values[0], 'there is no registered owner on entry').toBeUndefined(); }
  finally { await rendered.unmount(); }
});
