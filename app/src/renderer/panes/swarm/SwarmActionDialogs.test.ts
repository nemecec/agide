// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it } from 'vitest';
import { setValue } from '../../testing/dom';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { SwarmActionDialogs } from './SwarmActionDialogs';
import { closeSwarmDialog, openSwarmDialog } from './swarmDialogStore';
let rendered: Rendered;
afterEach(async () => { await rendered?.unmount(); closeSwarmDialog(); });
const button = () => document.querySelector<HTMLButtonElement>('[data-testid="swarm-stop-confirm"]')!;
for (const replacement of ['same', 'other'] as const) it(`keeps a ${replacement} replacement dialog when an earlier stop completes`, async () => {
  let resolve!: (value: unknown) => void;
  installFakeApi({ swarm_stop: () => new Promise(r => { resolve = r; }) });
  openSwarmDialog({ kind: 'stop-agent', swarmId: 's1', agent: 'worker' });
  rendered = await render(createElement(SwarmActionDialogs));
  await act(async () => button().click());
  await act(async () => openSwarmDialog({ kind: 'stop-agent', swarmId: replacement === 'same' ? 's1' : 's2', agent: 'worker' }));
  expect(button().getAttribute('aria-busy'), 'replacement has its own pending state').toBeNull();
  await act(async () => resolve({}));
  expect(button(), 'old completion leaves replacement open').not.toBeNull();
});
it('sends one message while pending and keeps the text after refusal for retry', async () => {
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ swarm_send: () => new Promise(r => { resolve = r; }) });
  openSwarmDialog({ kind: 'send', swarmId: 's1', agent: 'worker' });
  rendered = await render(createElement(SwarmActionDialogs));
  const field = document.querySelector<HTMLTextAreaElement>('textarea')!;
  await setValue(field, '  Please continue  ');
  const form = document.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'swarm_send')).toHaveLength(1);
  expect(fake.invoke).toHaveBeenCalledWith('swarm_send', { swarmId: 's1', agent: 'worker', message: 'Please continue', now: false });
  await act(async () => resolve({ ok: false, error: { code: 'refused', message: 'Agent unavailable' } }));
  expect(field.value).toBe('  Please continue  ');
  expect(document.body.textContent).toContain('Agent unavailable');
  fake.respond('swarm_send', {});
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(document.querySelector('[role=dialog]')).toBeNull();
});

it('stops only the displayed agent once while pending and keeps a refusal visible', async () => {
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ swarm_stop: () => new Promise(r => { resolve = r; }) });
  openSwarmDialog({ kind: 'stop-agent', swarmId: 's1', agent: 'worker' });
  rendered = await render(createElement(SwarmActionDialogs));
  await act(async () => { button().click(); button().click(); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'swarm_stop')).toHaveLength(1);
  expect(fake.invoke).toHaveBeenCalledWith('swarm_stop', { swarmId: 's1', agent: 'worker' });
  await act(async () => resolve({ ok: false, error: { code: 'refused', message: 'Cannot stop' } }));
  expect(document.body.textContent).toContain('Cannot stop');
  fake.respond('swarm_stop', {});
  await act(async () => button().click());
  expect(document.querySelector('[role=dialog]')).toBeNull();
});
