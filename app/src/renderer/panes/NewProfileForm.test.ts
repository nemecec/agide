// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../testing/dom';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { NewProfileForm } from './NewProfileForm';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const PALETTE = ['#5b7fa6', '#b5651d'];
const create = () => [...rendered!.container.querySelectorAll('button')].find((button) => button.textContent === 'Create') as HTMLButtonElement;
const nameField = () => rendered!.container.querySelector<HTMLInputElement>('[data-testid="profile-name"]')!;

describe('NewProfileForm', () => {
  it('keeps Create disabled until a name is typed, then creates the profile with the first palette colour', async () => {
    const fake = installFakeApi({ profile_create: {} });
    const onDone = vi.fn();
    rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone }));
    expect(create().disabled, 'no name yet').toBe(true);
    await setValue(nameField(), 'Work');
    await click(create());
    expect(fake.invoke, 'profile created with name and first colour').toHaveBeenCalledWith('profile_create', { name: 'Work', colour: '#5b7fa6' });
    expect(onDone, 'form closes after success').toHaveBeenCalledTimes(1);
  });

  it('creates the profile with the colour that was picked', async () => {
    const fake = installFakeApi({ profile_create: {} });
    rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone: vi.fn() }));
    await setValue(nameField(), 'Home');
    await click(rendered.container.querySelector('[aria-label="#b5651d"]')!);
    expect(rendered.container.querySelector('[aria-label="#b5651d"]')?.getAttribute('aria-checked'), 'picked swatch is checked').toBe('true');
    await click(create());
    expect(fake.invoke, 'picked colour sent').toHaveBeenCalledWith('profile_create', { name: 'Home', colour: '#b5651d' });
  });

  it('shows the problem and stays open when the profile cannot be created', async () => {
    installFakeApi({ profile_create: { ok: false, error: { code: 'failed', message: 'name taken' } } });
    const onDone = vi.fn();
    rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone }));
    await setValue(nameField(), 'Work');
    await click(create());
    expect(rendered.container.textContent, 'problem is shown').toContain('name taken');
    expect(onDone, 'form stays open').not.toHaveBeenCalled();
  });

  it('closes without creating when Cancel is pressed', async () => {
    const fake = installFakeApi();
    const onDone = vi.fn();
    rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone }));
    await click([...rendered.container.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!);
    expect(onDone, 'closed').toHaveBeenCalledTimes(1);
    expect(fake.invoke, 'nothing created').not.toHaveBeenCalledWith('profile_create', expect.anything());
  });
});

it('allows one creation at a time and retries with the preserved name after refusal', async () => {
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ profile_create: () => new Promise(r => { resolve = r; }) });
  const onDone = vi.fn();
  rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone }));
  await setValue(nameField(), 'Work');
  const form = rendered.container.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'profile_create')).toHaveLength(1);
  await act(async () => resolve({ ok: false, error: { code: 'refused', message: 'Try again' } }));
  expect(nameField().value).toBe('Work');
  expect(rendered.container.textContent).toContain('Try again');
  expect(onDone).not.toHaveBeenCalled();
  fake.respond('profile_create', {});
  await click(create());
  expect(onDone).toHaveBeenCalledTimes(1);
});

it('does not close a replacement popover when an unmounted creation completes', async () => {
  let resolve!: (value: unknown) => void;
  installFakeApi({ profile_create: () => new Promise(r => { resolve = r; }) });
  const onDone = vi.fn();
  rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone }));
  await setValue(nameField(), 'Work');
  await click(create());
  await rendered.unmount();
  rendered = undefined;
  await act(async () => resolve({}));
  expect(onDone).not.toHaveBeenCalled();
});

it('recovers from a rejected profile creation', async () => {
  let reject!: (value: unknown) => void;
  const fake = installFakeApi({ profile_create: () => new Promise((_r, j) => { reject = j; }) });
  const onDone = vi.fn();
  rendered = await render(createElement(NewProfileForm, { palette: PALETTE, onDone }));
  await setValue(nameField(), 'Work');
  const form = rendered.container.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'profile_create')).toHaveLength(1);
  await act(async () => reject(new Error('Try again')));
  expect(nameField().value).toBe('Work');
  expect(rendered.container.textContent).toContain('Try again');
  expect(onDone).not.toHaveBeenCalled();
  fake.respond('profile_create', {});
  await click(create());
  expect(onDone).toHaveBeenCalledTimes(1);
});
