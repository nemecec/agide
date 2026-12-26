// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummaryView } from '../../../core/summary/types';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { Toolbar } from '../../ui/Toolbar';
import { SessionSummaryMark, SummarizeSessionButton } from './SessionSummaryMark';
import { resetSummaryRuns } from './summaryRuns';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetSummaryRuns();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const view = (overrides: Partial<SessionSummaryView> = {}): SessionSummaryView => ({
  sessionId: 's1',
  summary: 'Fixing the retry loop in the uploader.',
  model: 'haiku',
  generatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  stale: false,
  ...overrides,
});

async function mount(summary: SessionSummaryView | null, extra: Record<string, unknown> = {}, onRowClick?: () => void): Promise<void> {
  fake = installFakeApi({ session_summary_get: summary, ...extra });
  rendered = await render(createElement('div', { onClick: onRowClick }, createElement(SessionSummaryMark, { sessionId: 's1' })));
}

describe('SessionSummaryMark', () => {
  it('draws nothing for a session without a summary and without a run to show', async () => {
    await mount(null);
    expect(byId('session-summary'), 'no mark').toBeNull();
    expect(fake.invoke.mock.calls[0], 'the summary of this session is asked for').toEqual(['session_summary_get', { sessionId: 's1' }]);
  });

  it('draws a quiet glyph for a summary, not stale, with the name of a summary', async () => {
    await mount(view());
    const button = byId('session-summary-button');
    expect(button?.getAttribute('aria-label'), 'the accessible name').toBe('Session summary');
    expect(button?.dataset['stale'], 'a current summary').toBe('false');
    expect(button?.dataset['running'], 'no run').toBe('false');
  });

  it('draws the glyph of a stale summary in the stale state', async () => {
    await mount(view({ stale: true }));
    expect(byId('session-summary-button')?.dataset['stale'], 'the stale state draws the tertiary colour').toBe('true');
  });

  it('shows the text and "<age>, by <model>" in the tooltip when the glyph has focus', async () => {
    await mount(view());
    await act(async () => byId('session-summary-button')?.focus());
    const tooltip = document.querySelector('.ui-tooltip');
    expect(tooltip?.textContent, 'the text and the byline').toContain('Fixing the retry loop in the uploader.');
    expect(tooltip?.textContent, 'the age and the model').toContain('5 minutes ago, by haiku');
  });

  it('shows control and bidirectional characters of a stored summary as visible escapes, also when the store did not clean the text', async () => {
    await mount(view({ summary: 'Fixed \u202Egnp.exe\u001b[31m red' }));
    await act(async () => byId('session-summary-button')?.focus());
    const tooltip = document.querySelector('.ui-tooltip')?.textContent ?? '';
    expect(tooltip, 'the bidirectional override shows as an escape').toContain('Fixed \\u{202E}gnp.exe');
    expect(tooltip, 'the escape character shows as an escape').toContain('\\u{001B}[31m red');
    expect(tooltip, 'no raw override reaches the page').not.toContain('\u202E');
    expect(tooltip, 'no raw escape character reaches the page').not.toContain('\u001b');
  });

  it('says "out of date" in the tooltip of a stale summary', async () => {
    await mount(view({ stale: true }));
    await act(async () => byId('session-summary-button')?.focus());
    expect(document.querySelector('.ui-tooltip')?.textContent, 'the stale note').toContain('out of date');
  });

  it('opens a popover with the text, the time and Refresh, and refreshes through session_summarize', async () => {
    const made = new Date(Date.now() - 5 * 60_000).toISOString();
    await mount(view({ generatedAt: made }), { session_summarize: view({ summary: 'Newer.' }) });
    await click(byId('session-summary-button')!);
    expect(byId('session-summary-text')?.textContent, 'the text').toBe('Fixing the retry loop in the uploader.');
    expect(byId('session-summary-time')?.textContent, 'the time with the model').toBe('5 minutes ago, by haiku');
    expect(byId('session-summary-time')?.querySelector('time')?.getAttribute('datetime'), 'a machine-readable time').toBe(made);
    const refresh = byId('session-summary-refresh');
    expect(refresh?.textContent, 'the button of the record').toBe('Refresh');
    await click(refresh!);
    expect(fake.invoke, 'the same command as the menu').toHaveBeenCalledWith('session_summarize', { sessionId: 's1' });
  });

  it('shows a run in progress as the running state with a disabled button, then the end of it', async () => {
    let finish: (value: unknown) => void = () => undefined;
    await mount(view(), { session_summarize: () => new Promise((resolve) => (finish = resolve)) });
    await click(byId('session-summary-button')!);
    await click(byId('session-summary-refresh')!);
    expect(byId('session-summary-button')?.dataset['running'], 'the glyph spins').toBe('true');
    expect(byId('session-summary-button')?.getAttribute('aria-label'), 'the name says so').toBe('Summarizing the session');
    expect(byId('session-summary-refresh')?.hasAttribute('disabled'), 'a second run cannot start').toBe(true);
    await act(async () => finish({}));
    expect(byId('session-summary-button')?.dataset['running'], 'the spin ends with the run').toBe('false');
  });

  it('shows the reason of a refused run as a Hint in the popover and keeps the old summary', async () => {
    await mount(view(), { session_summarize: { ok: false, error: { code: 'limit_reached', message: 'The limit of 50 summaries a day is reached. It starts again tomorrow.' } } });
    await click(byId('session-summary-button')!);
    await click(byId('session-summary-refresh')!);
    expect(byId('session-summary-reason')?.textContent, 'the reason').toBe('The limit of 50 summaries a day is reached. It starts again tomorrow.');
    expect(byId('session-summary-reason')?.getAttribute('role'), 'announced as an alert').toBe('alert');
    expect(byId('session-summary-text')?.textContent, 'the earlier text stays').toBe('Fixing the retry loop in the uploader.');
  });

  it('draws the mark for a first run that failed, so that its reason is visible, and offers "Summarize"', async () => {
    await mount(null, { session_summarize: { ok: false, error: { code: 'failed', message: 'The summary run ended with an error.' } } });
    expect(byId('session-summary'), 'no mark before a run').toBeNull();
    const { startSummary } = await import('./summaryRuns');
    await act(async () => startSummary('s1'));
    expect(byId('session-summary'), 'a failed run draws the mark').not.toBeNull();
    await click(byId('session-summary-button')!);
    expect(byId('session-summary-reason')?.textContent, 'the reason').toBe('The summary run ended with an error.');
    expect(byId('session-summary-refresh')?.textContent, 'no summary yet: the button starts one').toBe('Summarize');
    expect(byId('session-summary-text'), 'no text without a summary').toBeNull();
  });

  it('reloads the summary when its change is announced and after a Stop hook of the session, and not for another session', async () => {
    await mount(view());
    fake.respond('session_summary_get', view({ summary: 'After the refresh.' }));
    await act(async () => fake.emit({ type: 'session.summary_changed', sessionId: 's2' }));
    await click(byId('session-summary-button')!);
    expect(byId('session-summary-text')?.textContent, 'another session changes nothing').toBe('Fixing the retry loop in the uploader.');
    await act(async () => fake.emit({ type: 'session.summary_changed', sessionId: 's1' }));
    expect(byId('session-summary-text')?.textContent, 'the announced change is shown').toBe('After the refresh.');
    fake.respond('session_summary_get', view({ summary: 'Stale now.', stale: true }));
    await act(async () => fake.emit({ type: 'session.hook', sessionId: 's1', hookEvent: 'Stop', payload: {} }));
    expect(byId('session-summary-button')?.dataset['stale'], 'a turn can make it stale').toBe('true');
  });

  it('shows model text as text: markup, links and escape sequences make no element', async () => {
    const hostile = '<img src=x onerror=alert(1)> <a href="https://example.com">click</a> \\u{202E}';
    await mount(view({ summary: hostile, model: '<b>haiku</b>' }));
    await click(byId('session-summary-button')!);
    const popover = document.querySelector('.ui-popover');
    expect(popover?.querySelector('img, a, b, script'), 'no element made from the text').toBeNull();
    expect(byId('session-summary-text')?.textContent, 'the markup is the characters').toBe(hostile);
    expect(byId('session-summary-time')?.textContent, 'the model name is text too').toContain('<b>haiku</b>');
  });

  it('does not pass a click on the mark on to the row of the tree', async () => {
    const onRow = vi.fn();
    await mount(view(), {}, onRow);
    await click(byId('session-summary-button')!);
    expect(onRow, 'the row is not selected by the mark').not.toHaveBeenCalled();
  });
});

describe('SummarizeSessionButton', () => {
  async function bar(extra: Record<string, unknown> = {}): Promise<void> {
    fake = installFakeApi({ session_summarize: view(), ...extra });
    rendered = await render(createElement(Toolbar, { 'aria-label': 'Session' }, createElement(SummarizeSessionButton, { sessionId: 's1' })));
  }

  it('starts a summary of the session and shows the run until it ends', async () => {
    let finish: (value: unknown) => void = () => undefined;
    await bar({ session_summarize: () => new Promise((resolve) => (finish = resolve)) });
    expect(byId('summarize-session')?.textContent, 'the action of the record').toBe('Summarize');
    await click(byId('summarize-session')!);
    expect(fake.invoke, 'the same command as the menu').toHaveBeenCalledWith('session_summarize', { sessionId: 's1' });
    expect(byId('summarize-session')?.textContent, 'the running label').toBe('Summarizing…');
    expect(byId('summarize-session')?.hasAttribute('disabled'), 'disabled while it runs').toBe(true);
    await act(async () => finish({}));
    expect(byId('summarize-session')?.textContent, 'ready again').toBe('Summarize');
  });
});

it('updates the visible age without another summary event', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    await mount(view({ generatedAt: new Date().toISOString() }));
    await act(async () => byId('session-summary-button')?.focus());
    expect(document.querySelector('.ui-tooltip')?.textContent, 'fresh age').toContain('just now');
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60 * 60_000); });
    expect(document.querySelector('.ui-tooltip')?.textContent, 'visible clock advances').toContain('3 hours ago');
  } finally { vi.useRealTimers(); }
});
