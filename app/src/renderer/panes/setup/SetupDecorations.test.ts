// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { LeafDecorations } from '../tree/leafDecorations';
import { SetupDecorations } from './SetupDecorations';
import { setupStatus } from './setupFake.setup';
import { resetSetupStore } from './setupStore';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetSetupStore();
  document.body.innerHTML = '';
});

describe('the done mark of a setup leaf', () => {
  it('shows a mark for a step that is done and nothing for an open or a skipped one', async () => {
    resetSetupStore();
    installFakeApi({ setup_status: setupStatus({ git: { state: 'done' }, ssh: { state: 'skipped' } }) });
    rendered = await render(createElement('div', null, createElement(SetupDecorations, { surfaceId: 'git' }), createElement(SetupDecorations, { surfaceId: 'login' }), createElement(SetupDecorations, { surfaceId: 'ssh' })));
    const marks = [...rendered.container.querySelectorAll('[data-testid="setup-done-mark"]')];
    expect(marks, 'one mark, for git').toHaveLength(1);
    expect(marks[0]?.getAttribute('aria-label'), 'named for assistive technology').toBe('Done');
  });

  it('reads the status once for every leaf of the tree, and the tree row for a setup leaf uses the mark', async () => {
    resetSetupStore();
    const fake = installFakeApi({ setup_status: setupStatus({ git: { state: 'done' } }) });
    rendered = await render(createElement('div', null, createElement(LeafDecorations, { nodeId: 'leaf-git', surfaceType: 'profile-setup', surfaceId: 'git' }), createElement(LeafDecorations, { nodeId: 'leaf-login', surfaceType: 'profile-setup', surfaceId: 'login' })));
    expect(fake.invoke.mock.calls.filter((call) => call[0] === 'setup_status'), 'one read').toHaveLength(1);
    expect(rendered.container.querySelectorAll('[data-testid="setup-done-mark"]'), 'the done leaf is marked').toHaveLength(1);
  });
});

describe('the mark of a leaf whose step the status does not list', () => {
  it('says that the step is not needed, and shows nothing while the status is unknown', async () => {
    resetSetupStore();
    installFakeApi({ setup_status: setupStatus({}, { steps: setupStatus().steps.filter((candidate) => candidate.id !== 'copy') }) });
    rendered = await render(createElement('div', null, createElement(SetupDecorations, { surfaceId: 'copy' }), createElement(SetupDecorations, { surfaceId: 'login' })));
    const marks = [...rendered.container.querySelectorAll('[data-testid="setup-not-needed-mark"]')];
    expect(marks.map((mark) => mark.textContent), 'one mark, for copy').toEqual(['Not needed']);
    expect(marks[0]?.getAttribute('title'), 'says why').toBe('Not needed for this profile');
  });

  it('shows no mark before the first status', async () => {
    resetSetupStore();
    installFakeApi({ setup_status: { ok: false, error: { code: 'failed', message: 'x' } } });
    rendered = await render(createElement(SetupDecorations, { surfaceId: 'copy' }));
    expect(rendered.container.querySelector('[data-testid="setup-not-needed-mark"]'), 'nothing').toBeNull();
  });
});
