// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ResourcesSection } from '../settings/ResourcesSection';
import { LeaseChip } from '../tree/LeaseChip';
import { CoordinationPane } from './CoordinationPane';

const NOT_BUILT = { ok: false, error: { code: 'not_built', message: 'not built yet' } };

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

describe('the coordination stubs of the renderer', () => {
  it('the pane asks for the resource list once and shows its empty state whatever the answer', async () => {
    const fake = installFakeApi({ resource_list: NOT_BUILT });
    rendered = await render(createElement(CoordinationPane, { instanceId: 'p1', config: {}, inputs: {} }));
    expect(fake.invoke.mock.calls, 'one call').toEqual([['resource_list', {}]]);
    expect(rendered.container.querySelector('[data-testid="coord-pane"]')?.textContent, 'the empty state').toContain('not built yet');
  });

  it('the lease chip and the settings section ask once each and show nothing', async () => {
    const fake = installFakeApi({ resource_list: NOT_BUILT });
    rendered = await render(createElement('div', null, createElement(LeaseChip, { sessionId: 's1' }), createElement(ResourcesSection)));
    expect(fake.invoke.mock.calls, 'one call each').toEqual([
      ['resource_list', {}],
      ['resource_list', {}],
    ]);
    expect(rendered.container.textContent, 'nothing shown').toBe('');
  });
});
