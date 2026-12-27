// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ApprovalBar } from './ApprovalBar';
import type { BrowserApproval } from './model';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
});

const approval = (over: Partial<BrowserApproval> = {}): BrowserApproval => ({ id: 'a1', origin: 'https://example.test', tool: 'computer', summary: 'click Save', grantable: true, kind: 'act', service: 'web', tabNumber: 1, ...over });
async function mount(value: BrowserApproval) {
  vi.useFakeTimers();
  const fake = installFakeApi({ browser_answer_approval: {} });
  const answered = vi.fn();
  rendered = await render(createElement(ApprovalBar, { approval: value, onAnswered: answered }));
  await act(async () => { vi.advanceTimersByTime(600); });
  return { fake, answered };
}
const buttons = () => [...rendered!.container.querySelectorAll('button')];
const press = (label: string) => act(async () => buttons().find((button) => button.textContent === label)!.click());
const openMore = () => act(async () => buttons().find((button) => button.textContent === 'More')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false })));
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

describe('ApprovalBar', () => {
  it('names the origin, the tool and what the agent wants to do', async () => {
    await mount(approval({ object: 'issue ABC-1' }));
    const text = rendered!.container.textContent!;
    expect(text, 'origin').toContain('https://example.test');
    expect(text, 'verb for acting').toContain('act on');
    expect(text, 'object').toContain('issue ABC-1');
    expect(text, 'tool').toContain('Tool: computer');
    expect(text, 'summary').toContain('Text written by the agentclick Save');
  });

  it('says open for a navigation request', async () => {
    await mount(approval({ kind: 'navigate' }));
    expect(rendered!.container.textContent, 'verb for navigating').toContain('An agent asks to open');
  });

  it('names the session and labels the navigation summary', async () => {
    await mount(approval({ kind: 'navigate', sessionTitle: 'Check the dashboard', tool: 'navigate', summary: 'Open https://example.test' }));
    const text = rendered!.container.textContent!;
    expect(text, 'session named').toContain('The session Check the dashboard asks to open');
    expect(rendered!.container.querySelector('strong')?.textContent, 'only the session name is emphasised, the sentence is regular weight').toBe('Check the dashboard');
    expect(rendered!.container.querySelector('[data-testid="approval-agent-summary"]')?.textContent, 'agent summary').toBe('Open https://example.test');
  });

  it('makes Allow once the primary action and Deny a secondary one', async () => {
    await mount(approval({ service: 'web' }));
    expect(buttons().find((button) => button.textContent === 'Allow once')?.getAttribute('data-variant'), 'Allow once is primary').toBe('primary');
    expect(buttons().find((button) => button.textContent === 'Deny')?.getAttribute('data-variant'), 'Deny is secondary').toBe('secondary');
  });

  it.each(['Allow once', 'Deny'])('sends %s with the request id and tells the pane afterwards', async (label) => {
    const { fake, answered } = await mount(approval());
    await press(label);
    expect(fake.invoke, 'answer sent').toHaveBeenCalledWith('browser_answer_approval', { id: 'a1', answer: label === 'Deny' ? 'deny' : 'once' });
    expect(answered, 'pane told').toHaveBeenCalledTimes(1);
    await press(label);
    expect(fake.invoke, 'one answer').toHaveBeenCalledTimes(1);
  });

  it('sends a session allowance from the menu', async () => {
    const { fake } = await mount(approval());
    await openMore();
    await act(async () => {
      const item = menuItems().find((candidate) => candidate.textContent === 'Allow for this session')!;
      item.focus();
      item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(fake.invoke, 'session sent').toHaveBeenCalledWith('browser_answer_approval', { id: 'a1', answer: 'session' });
  });

  it('offers a standing allowance for a web site only, not for a service tab', async () => {
    await mount(approval({ service: 'web' }));
    await openMore();
    expect(menuItems().map((item) => item.textContent), 'web').toEqual(['Allow for this session', 'Always allow this site']);
    await rendered!.unmount();
    await mount(approval({ service: 'jira' }));
    await openMore();
    expect(menuItems().map((item) => item.textContent), 'service').toEqual(['Allow for this session']);
  });

  it('offers only deny and allow once for a request that keeps no grant', async () => {
    await mount(approval({ grantable: false, appNote: 'The tab holds a password or another sensitive value.' }));
    expect(buttons().map((button) => button.textContent), 'no More menu').toEqual(['Deny', 'Allow once']);
  });

  it('shows the app note apart from the labelled agent summary', async () => {
    await mount(approval({ grantable: false, appNote: 'The tab holds a password or another sensitive value.', summary: 'click Save' }));
    const note = rendered!.container.querySelector('[data-testid="approval-app-note"]');
    const said = rendered!.container.querySelector('[data-testid="approval-agent-summary"]');
    expect(note?.textContent, 'the app note in its own element').toBe('The tab holds a password or another sensitive value.');
    expect(note?.tagName, 'the app note is in bold').toBe('STRONG');
    expect(said?.textContent, 'the agent summary alone, without the app note').toBe('click Save');
    expect(said?.parentElement?.textContent, 'authorship label').toContain('Text written by the agent');
  });

  it('shows no app note when the request has none', async () => {
    await mount(approval());
    expect(rendered!.container.querySelector('[data-testid="approval-app-note"]'), 'no note').toBeNull();
  });
});

it('keeps a refused approval visible with its error and allows retry', async () => {
  const { fake, answered } = await mount(approval());
  fake.respond('browser_answer_approval', { ok: false, error: { code: 'refused', message: 'Approval unavailable' } });
  await press('Allow once');
  expect(answered).not.toHaveBeenCalled();
  expect(rendered!.container.textContent).toContain('Approval unavailable');
  fake.respond('browser_answer_approval', {});
  await act(async () => { vi.advanceTimersByTime(600); });
  await press('Deny');
  expect(answered).toHaveBeenCalledTimes(1);
});
it('answers once while pending and ignores completion after the displayed request changes', async () => {
  const { fake, answered } = await mount(approval());
  let resolve!: (value: unknown) => void;
  fake.respond('browser_answer_approval', () => new Promise(r => { resolve = r; }));
  await act(async () => { buttons().find(b => b.textContent === 'Allow once')!.click(); buttons().find(b => b.textContent === 'Deny')!.click(); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'browser_answer_approval')).toHaveLength(1);
  await rendered!.rerender(createElement(ApprovalBar, { approval: approval({ id: 'a2' }), onAnswered: answered }));
  await act(async () => resolve({}));
  expect(answered).not.toHaveBeenCalled();
  fake.respond('browser_answer_approval', {});
  await act(async () => { vi.advanceTimersByTime(600); });
  await press('Deny');
  expect(fake.invoke).toHaveBeenLastCalledWith('browser_answer_approval', { id: 'a2', answer: 'deny' });
  expect(answered).toHaveBeenCalledTimes(1);
});
it('takes the second click of a double click for no answer to the request that came to its place', async () => {
  const { fake } = await mount(approval());
  const clickAllow = (detail: number) => act(async () => { const button = buttons().find((candidate) => candidate.textContent === 'Allow once')!; button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })); });
  await clickAllow(1);
  await rendered!.rerender(createElement(ApprovalBar, { approval: approval({ id: 'a2' }), onAnswered: () => {} }));
  await act(async () => { vi.advanceTimersByTime(600); });
  await clickAllow(2);
  const answers = () => fake.invoke.mock.calls.filter((call) => call[0] === 'browser_answer_approval').map((call) => (call[1] as { id: string }).id);
  expect(answers(), 'only the request that the user saw').toEqual(['a1']);
  await clickAllow(1);
  expect(answers(), 'a click of its own').toEqual(['a1', 'a2']);
});

it('shows a rejected answer and permits retry', async () => {
  const { fake, answered } = await mount(approval());
  fake.respond('browser_answer_approval', () => Promise.reject(new Error('Connection lost')));
  await press('Allow once');
  expect(rendered!.container.textContent, 'the failure is visible').toContain('The answer could not be sent. Try again.');
  fake.respond('browser_answer_approval', {});
  await act(async () => { vi.advanceTimersByTime(600); });
  await press('Deny');
  expect(answered).toHaveBeenCalledTimes(1);
});
