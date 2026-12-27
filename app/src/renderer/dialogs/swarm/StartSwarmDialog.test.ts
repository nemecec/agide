// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwarmDefinitionInput } from '../../../core/swarm/definition';
import { chooseOption, click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { DialogRoot } from '../../ui/Dialog';
import { BASE_LOOKUP_DELAY_MS, StartSwarmDialog } from './StartSwarmDialog';

let rendered: Rendered | undefined;
let fake: FakeApi;
const onClose = vi.fn();
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  onClose.mockReset();
  vi.useRealTimers();
});

const layoutAnswers = {
  layout_get: { layoutId: 'default', revision: 1, layout: { instances: { main: { type: 'agide/surface-host', config: {} } }, arrangement: { tabs: { panes: ['main'] } } } },
  layout_apply: {},
};

async function mount(responders: Record<string, unknown> = {}, parentFolderId: string | null = null, draft?: SwarmDefinitionInput) {
  fake = installFakeApi({ task_repositories: { repositories: ['/repos/one', '/repos/two'] }, swarm_start: { swarmId: 's1', folderId: 'f1', agents: [], warnings: [] }, ...layoutAnswers, ...responders });
  rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => undefined, children: createElement(StartSwarmDialog, { parentFolderId, onClose, ...(draft === undefined ? {} : { draft }) }) }));
}
const byId = <T extends HTMLElement>(id: string): T | null => document.querySelector<T>(`[data-testid="${id}"]`);
const input = (id: string) => byId<HTMLInputElement>(id)!;
const area = (id: string) => byId<HTMLTextAreaElement>(id)!;
const mouseDown = (element: Element) => act(async () => void element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
const sentDefinition = () => (fake.invoke.mock.calls.find((call) => call[0] === 'swarm_start')?.[1] as { definition: Record<string, unknown>; parentFolderId?: string }) ?? undefined;

async function fillMinimal() {
  await setValue(area('swarm-goal-input'), 'Research the options');
  await click(document.querySelector('[data-testid="swarm-agent-more-0"] button')!);
  await setValue(area('swarm-agent-prompt-0'), 'Read and summarise');
  await click(document.querySelector('[data-testid="swarm-agent-workspace-0-scratch"]')!);
}

describe('StartSwarmDialog', () => {
  it('opens on the form with the goal focused, a parent for the swarm and one agent row', async () => {
    await mount({}, 'f9');
    expect(byId('start-swarm-dialog')?.getAttribute('data-parent-folder'), 'parent folder').toBe('f9');
    expect(document.activeElement, 'goal has focus').toBe(area('swarm-goal-input'));
    expect(document.querySelectorAll('[data-testid="swarm-agent-form-row"]'), 'one agent row').toHaveLength(1);
    expect(byId('swarm-tab-form')?.getAttribute('aria-selected'), 'Form tab is selected').toBe('true');
  });

  it('shows the problems of an empty definition only after Start was pressed, on their fields and above the footer', async () => {
    await mount();
    expect(byId('swarm-issues'), 'no notice before Start').toBeNull();
    await click(byId('swarm-start')!);
    expect(fake.invoke.mock.calls.some((call) => call[0] === 'swarm_start'), 'nothing is sent while invalid').toBe(false);
    expect(byId('swarm-issues')?.textContent, 'the notice lists the goal and the prompt').toMatch(/goal.*\n?.*agents\.0\.prompt/s);
    expect(document.querySelector('#' + CSS.escape(area('swarm-goal-input').id) + '[aria-invalid="true"]'), 'the goal field is marked invalid').not.toBeNull();
  });

  it('sends the definition of the form to swarm_start with the parent folder and closes', async () => {
    await mount({}, 'f9');
    await fillMinimal();
    await click(byId('swarm-start')!);
    const call = sentDefinition();
    expect(call.parentFolderId, 'parent folder passed on').toBe('f9');
    expect(call.definition, 'definition from the form').toMatchObject({ version: 1, goal: 'Research the options', agents: [{ name: 'agent-1', prompt: 'Read and summarise', workspace: 'scratch' }] });
    expect(onClose, 'dialog closed after a successful start').toHaveBeenCalledTimes(1);
    await flush();
    expect(fake.invoke, 'the swarm pane is opened').toHaveBeenCalledWith('layout_apply', expect.anything());
  });

  it('omits the parent folder when opened at the top level', async () => {
    await mount();
    await fillMinimal();
    await click(byId('swarm-start')!);
    expect(sentDefinition().parentFolderId, 'no parent').toBeUndefined();
  });

  it('shows the answer of the manager above the footer, with the fields it names, and stays open', async () => {
    await mount({ swarm_start: { ok: false, error: { code: 'invalid_input', message: 'agents.0.owns: overlaps with agent-2', details: [{ path: ['agents', 0, 'owns'], message: 'overlaps with agent-2' }] } } });
    await fillMinimal();
    await click(byId('swarm-start')!);
    expect(byId('swarm-start-error')?.textContent, 'manager message and issues').toContain('overlaps with agent-2');
    expect(byId('swarm-start-error')?.querySelector('li')?.textContent, 'issue line with its path').toBe('agents.0.owns: overlaps with agent-2');
    expect(onClose, 'stays open').not.toHaveBeenCalled();
    expect((byId('swarm-start') as HTMLButtonElement).disabled, 'Start works again').toBe(false);
  });

  it('shows an answer without details as one message', async () => {
    await mount({ swarm_start: { ok: false, error: { code: 'limit_reached', message: 'spawn depth is at the limit' } } });
    await fillMinimal();
    await click(byId('swarm-start')!);
    expect(byId('swarm-start-error')?.textContent, 'plain message').toBe('spawn depth is at the limit');
  });

  it('lists the recent repositories, offers another path and shows the base once a repository is chosen', async () => {
    await mount();
    expect(byId('swarm-base'), 'no base without a repository').toBeNull();
    await chooseOption(byId('swarm-repo')!, '/repos/two');
    expect(byId('swarm-repo')!.getAttribute('data-value'), 'repository chosen').toBe('/repos/two');
    await setValue(input('swarm-base'), 'develop');
    await chooseOption(byId('swarm-repo')!, 'Another path…');
    await setValue(input('swarm-repo-path'), '/elsewhere');
    expect(input('swarm-repo-path').value, 'typed path').toBe('/elsewhere');
    await chooseOption(byId('swarm-repo')!, 'No repository');
    expect(byId('swarm-repo-path'), 'path field hidden again').toBeNull();
  });

  it('fills the form from a template and keeps the repository empty until the user names one', async () => {
    await mount();
    await chooseOption(byId('swarm-template')!, 'Implement, test and review');
    expect(document.querySelectorAll('[data-testid="swarm-agent-form-row"]'), 'three agents').toHaveLength(3);
    expect(input('swarm-agent-name-2').value, 'reviewer agent').toBe('review');
    await click(byId('swarm-start')!);
    expect(byId('swarm-issues')?.textContent, 'the repository is asked for').toContain('needs a repository');
  });

  it('adds and removes agents, and keeps at least one', async () => {
    await mount();
    expect((byId('swarm-agent-remove-0') as HTMLButtonElement).disabled, 'the only agent cannot be removed').toBe(true);
    await click(byId('swarm-add-agent')!);
    expect(input('swarm-agent-name-1').value, 'new agent gets the next name').toBe('agent-2');
    await click(byId('swarm-agent-remove-0')!);
    expect(document.querySelectorAll('[data-testid="swarm-agent-form-row"]'), 'one left').toHaveLength(1);
    expect(input('swarm-agent-name-0').value, 'the second agent remained').toBe('agent-2');
  });

  it('round-trips the form through the JSON tab, including keys the form has no field for', async () => {
    await mount();
    await fillMinimal();
    await mouseDown(byId('swarm-tab-json')!);
    const parsed = JSON.parse(area('swarm-json').value) as { agents: Record<string, unknown>[] };
    expect(parsed.agents[0], 'the form shows in the JSON').toMatchObject({ name: 'agent-1', workspace: 'scratch' });
    parsed.agents[0]!['effort'] = 'low';
    parsed.agents[0]!['name'] = 'scout';
    await setValue(area('swarm-json'), JSON.stringify(parsed));
    await mouseDown(byId('swarm-tab-form')!);
    expect(input('swarm-agent-name-0').value, 'the edit reached the form').toBe('scout');
    await click(byId('swarm-start')!);
    expect(sentDefinition().definition['agents'], 'the effort survived the round trip').toMatchObject([{ name: 'scout', effort: 'low' }]);
  });

  it('shows the validation messages live in the JSON tab and refuses to leave it with broken JSON', async () => {
    await mount();
    await mouseDown(byId('swarm-tab-json')!);
    expect(byId('swarm-issues')?.textContent, 'issues of the empty definition show at once').toContain('goal');
    await setValue(area('swarm-json'), '{ "version": ');
    expect(document.querySelector('.ui-field-note[data-kind="error"]')?.textContent, 'syntax error on the field').toMatch(/JSON/i);
    await mouseDown(byId('swarm-tab-form')!);
    expect(byId('swarm-tab-json')?.getAttribute('aria-selected'), 'still on the JSON tab').toBe('true');
    await setValue(area('swarm-json'), '[]');
    await mouseDown(byId('swarm-tab-form')!);
    expect(byId('swarm-tab-json')?.getAttribute('aria-selected'), 'a JSON array is not a definition').toBe('true');
  });

  it('sends JSON typed in the editor and does not send it while invalid', async () => {
    await mount();
    await mouseDown(byId('swarm-tab-json')!);
    await setValue(area('swarm-json'), JSON.stringify({ version: 1, goal: 'Typed', budget: { usdTotal: 1 }, agents: [{ name: 'a', prompt: 'p', workspace: 'scratch' }] }));
    await click(byId('swarm-start')!);
    expect(sentDefinition().definition, 'the typed definition').toMatchObject({ goal: 'Typed' });
  });

  it('previews the commands and each agent with model, effort and mode once the definition is valid', async () => {
    await mount();
    await click(document.querySelector('[data-testid="swarm-preview-disclosure"] button')!);
    expect(byId('swarm-preview'), 'no preview while invalid').toBeNull();
    await fillMinimal();
    expect(byId('swarm-preview-agent')?.textContent, 'agent line').toBe('agent-1: sonnet, effort medium, mode Auto');
    expect(byId('swarm-preview')?.querySelector('pre')?.textContent, 'commands').toBe('mkdir <swarm data>/agent-1');
  });

  it('lets the budget, mode and connectors be edited', async () => {
    await mount();
    await fillMinimal();
    await setValue(input('swarm-usd-total'), '7.5');
    await setValue(input('swarm-usd-agent'), '2');
    await setValue(input('swarm-minutes'), '30');
    await setValue(input('swarm-review-share'), '0.25');
    await chooseOption(byId('swarm-mode')!, 'Plan first');
    await click(document.querySelector('[data-testid="swarm-connectors"]')!);
    await click(byId('swarm-start')!);
    const definition = sentDefinition().definition as { permissionMode: string; budget: Record<string, number>; agents: { connectors?: boolean }[] };
    expect(definition.permissionMode, 'mode').toBe('plan');
    expect(definition.budget, 'budget').toMatchObject({ usdTotal: 7.5, usdPerAgent: 2, wallClockMinutes: 30, reviewShare: 0.25 });
    expect(definition.agents[0]?.connectors, 'connectors').toBe(true);
  });

  it('cancels with the Cancel button', async () => {
    await mount();
    await click(document.querySelector('[data-dialog-cancel]')!);
    expect(onClose, 'closed').toHaveBeenCalledTimes(1);
  });
});

const COMMIT = 'a'.repeat(40);
const POLICY = 'b'.repeat(64);
const FIX_DRAFT: SwarmDefinitionInput = {
  version: 1,
  goal: `Make the project check pass on this commit: pnpm test. Do not delete, skip or weaken tests.`,
  purpose: { kind: 'base_fix', commitId: COMMIT, policyHash: POLICY },
  repository: { path: '/repos/one', base: COMMIT },
  budget: { usdTotal: 3 },
  agents: [{ name: 'fixer', prompt: 'Fix the check.\n<untrusted-data-0123456789abcdef source="swarm-agent">\nFAIL rejects an empty name\n</untrusted-data-0123456789abcdef>' }],
};
const redVerdict = [{ state: 'red', job: { id: 'bjob_0000000000000001', swarmId: 'sw7', commitId: COMMIT, policyHash: POLICY, trigger: 'swarm_start', state: 'red', checkIds: [], requestedAt: 't', endedAt: 't' }, check: null, baseline: null, policyHash: POLICY }];
const verdictCalls = () => fake.invoke.mock.calls.filter((call) => call[0] === 'review_base_verdict').map((call) => call[1]);

describe('StartSwarmDialog on a red base', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));

  /** Lets the pause after the last key pass and the answer arrive. */
  const settle = async (): Promise<void> => {
    await act(async () => void (await vi.advanceTimersByTimeAsync(BASE_LOOKUP_DELAY_MS)));
    await flush();
  };
  async function chooseBase(base: string): Promise<void> {
    await chooseOption(byId('swarm-repo')!, '/repos/one');
    await setValue(input('swarm-base'), base);
    await settle();
  }

  it('shows the banner for a commit whose newest stored check result is red, and starting stays possible', async () => {
    await mount({ review_base_verdict: redVerdict });
    await fillMinimal();
    await chooseBase(COMMIT);
    expect(verdictCalls(), 'the repository and the commit are asked about').toEqual([{ repository: '/repos/one', base: COMMIT }]);
    expect(byId('swarm-red-base')?.textContent, 'the warning and its action').toContain('The project check fails on this commit');
    expect(byId('swarm-fix-base')?.textContent, 'the action').toBe('Fix the base first');
    await click(byId('swarm-start')!);
    expect(sentDefinition().definition, 'the swarm starts on the red base when the user chooses to').toMatchObject({ repository: { base: COMMIT } });
  });

  it('asks about a branch, an abbreviated id and the empty field, which means the current head', async () => {
    await mount({ review_base_verdict: redVerdict });
    await chooseBase('main');
    await setValue(input('swarm-base'), COMMIT.slice(0, 12));
    await settle();
    await setValue(input('swarm-base'), '');
    await settle();
    expect(verdictCalls(), 'each value, and no base at all for the empty field').toEqual([
      { repository: '/repos/one', base: 'main' },
      { repository: '/repos/one', base: COMMIT.slice(0, 12) },
      { repository: '/repos/one' },
    ]);
    expect(byId('swarm-red-base'), 'the head is red').not.toBeNull();
  });

  it('trims the base it asks about and waits for a pause in the typing', async () => {
    await mount({ review_base_verdict: [] });
    await chooseOption(byId('swarm-repo')!, '/repos/one');
    await setValue(input('swarm-base'), ' ma');
    await act(async () => void (await vi.advanceTimersByTimeAsync(BASE_LOOKUP_DELAY_MS - 1)));
    expect(verdictCalls(), 'nothing is asked while the keys come').toEqual([]);
    await setValue(input('swarm-base'), ' main ');
    await settle();
    expect(verdictCalls(), 'one question for the last value, without its spaces').toEqual([{ repository: '/repos/one', base: 'main' }]);
  });

  it('asks nothing for a base that reads as an option, or for one the definition would refuse', async () => {
    await mount({ review_base_verdict: redVerdict });
    await chooseOption(byId('swarm-repo')!, '/repos/one');
    await setValue(input('swarm-base'), '--upload-pack=x');
    await settle();
    await setValue(input('swarm-base'), 'b'.repeat(201));
    await settle();
    expect(verdictCalls(), 'an option and a base over the limit').toEqual([]);
    expect(byId('swarm-red-base'), 'no banner').toBeNull();
    await setValue(input('swarm-base'), 'b'.repeat(200));
    await settle();
    expect(verdictCalls(), 'the longest base the definition accepts').toEqual([{ repository: '/repos/one', base: 'b'.repeat(200) }]);
  });

  it('takes the banner back when the repository is cleared', async () => {
    await mount({ review_base_verdict: redVerdict });
    await chooseBase(COMMIT);
    expect(byId('swarm-red-base'), 'the banner').not.toBeNull();
    await chooseOption(byId('swarm-repo')!, 'No repository');
    await settle();
    expect(byId('swarm-red-base'), 'no repository, no banner').toBeNull();
    expect(verdictCalls(), 'nothing is asked without a repository').toHaveLength(1);
  });

  it('shows no banner for a green verdict, no stored verdict or a command that is not built', async () => {
    await mount({ review_base_verdict: [{ ...redVerdict[0], state: 'green' }] });
    await chooseBase(COMMIT);
    expect(byId('swarm-red-base'), 'a green verdict').toBeNull();
    expect(byId('swarm-base-check-error'), 'a green verdict is no error').toBeNull();
    await rendered!.unmount();
    await mount({ review_base_verdict: [] });
    await chooseBase(COMMIT);
    expect(byId('swarm-red-base'), 'no stored verdict').toBeNull();
    await rendered!.unmount();
    await mount({ review_base_verdict: { ok: false, error: { code: 'not_built', message: 'review_base_verdict is not built yet' } } });
    await chooseBase(COMMIT);
    expect(byId('swarm-red-base'), 'a command that is not built').toBeNull();
    expect(byId('swarm-base-check-error'), 'and says nothing about it').toBeNull();
  });

  it('says in a small line that the check of the base could not be looked up, and keeps the form usable', async () => {
    await mount({ review_base_verdict: { ok: false, error: { code: 'not_found', message: 'no commit named develop' } } });
    await fillMinimal();
    await chooseBase('develop');
    expect(byId('swarm-base-check-error')?.textContent, 'the message of the app').toContain('no commit named develop');
    expect(byId('swarm-red-base'), 'no banner').toBeNull();
    await setValue(input('swarm-base'), 'main');
    expect(byId('swarm-base-check-error'), 'the line goes while the next answer is awaited').toBeNull();
    await click(byId('swarm-start')!);
    expect(sentDefinition(), 'starting is not blocked').toBeDefined();
  });

  it('shows the message of a call that throws', async () => {
    await mount({
      review_base_verdict: () => {
        throw new Error('the connection closed');
      },
    });
    await chooseBase('main');
    expect(byId('swarm-base-check-error')?.textContent, 'the message').toContain('the connection closed');
  });

  it('takes the banner back when the base changes to another commit', async () => {
    await mount({ review_base_verdict: (request: unknown) => ((request as { base?: string }).base === COMMIT ? redVerdict : []) });
    await chooseBase(COMMIT);
    expect(byId('swarm-red-base'), 'the banner').not.toBeNull();
    await setValue(input('swarm-base'), 'main');
    expect(byId('swarm-red-base'), 'gone while the next answer is awaited').toBeNull();
    await settle();
    expect(byId('swarm-red-base'), 'a commit with no red verdict has none').toBeNull();
  });

  it('ignores a red answer that arrives after the base changed', async () => {
    let answerLate: (value: unknown) => void = () => undefined;
    await mount({
      review_base_verdict: (request: unknown) => ((request as { base?: string }).base === COMMIT ? new Promise((resolve) => (answerLate = resolve)) : []),
    });
    await chooseBase(COMMIT);
    await setValue(input('swarm-base'), 'main');
    await settle();
    await act(async () => answerLate(redVerdict));
    await flush();
    expect(verdictCalls(), 'both values are asked').toHaveLength(2);
    expect(byId('swarm-red-base'), 'the answer for the earlier base shows nothing').toBeNull();
  });

  it('keeps form edits made while the fix draft is loading', async () => {
    let answer!: (value: unknown) => void;
    await mount({ review_base_verdict: redVerdict, review_base_fix_draft: () => new Promise((resolve) => { answer = resolve; }) });
    await chooseBase(COMMIT);
    await click(byId('swarm-fix-base')!);
    await setValue(area('swarm-goal-input'), 'My latest goal');
    await act(async () => answer({ definition: FIX_DRAFT }));
    expect(area('swarm-goal-input').value).toBe('My latest goal');
    expect(byId('swarm-base-error')?.textContent).toContain('changed');
    expect(byId('swarm-purpose')).toBeNull();
  });

  it('loads the draft of the fix into the dialog, keeps its purpose and says what it is', async () => {
    await mount({ review_base_verdict: redVerdict, review_base_fix_draft: { definition: FIX_DRAFT } });
    await chooseBase(COMMIT);
    await click(byId('swarm-fix-base')!);
    expect(fake.invoke, 'the swarm that requested the job, the commit and the policy').toHaveBeenCalledWith('review_base_fix_draft', { swarmId: 'sw7', commitId: COMMIT, policyHash: POLICY });
    expect(area('swarm-goal-input').value, 'the goal of the draft').toBe(FIX_DRAFT.goal);
    expect(byId('swarm-red-base'), 'the banner is not needed for the commit the draft fixes').toBeNull();
    expect(byId('swarm-purpose')?.textContent, 'the note names the commit and the data in the prompt').toMatch(/fixes the project check on commit aaaaaaaaaaaa.*rung C.*as\s+data/s);
    expect(byId('swarm-purpose')?.textContent, 'the note says whom the fix helps').toContain('Swarms that run on this commit keep their base; the fix helps the swarms that start after it is merged.');
    expect(byId('swarm-purpose-mismatch'), 'the base is the commit').toBeNull();
    await click(byId('swarm-start')!);
    expect(sentDefinition().definition, 'the draft is what Start sends, with its purpose').toMatchObject({ purpose: { kind: 'base_fix', commitId: COMMIT, policyHash: POLICY }, agents: [{ name: 'fixer', prompt: FIX_DRAFT.agents[0]!.prompt }] });
  });

  it('warns when the base of a fix draft is changed to another commit', async () => {
    await mount({}, null, FIX_DRAFT);
    await setValue(input('swarm-base'), 'develop');
    expect(byId('swarm-purpose-mismatch')?.textContent, 'the swarm fixes a commit other than the one it names').toContain('differs from the commit this swarm fixes');
  });

  it('shows the message of the app when the draft cannot be made, and keeps the form', async () => {
    await mount({ review_base_verdict: redVerdict, review_base_fix_draft: { ok: false, error: { code: 'not_found', message: 'the swarm does not exist' } } });
    await setValue(area('swarm-goal-input'), 'My own goal');
    await chooseBase(COMMIT);
    await click(byId('swarm-fix-base')!);
    expect(byId('swarm-base-error')?.textContent, 'the message').toBe('the swarm does not exist');
    expect(area('swarm-goal-input').value, 'the form is as the user left it').toBe('My own goal');
    expect(byId('swarm-red-base'), 'the banner stays').not.toBeNull();
  });

  it('opens on the draft it is given, and on an empty form without one', async () => {
    await mount({}, null, FIX_DRAFT);
    expect(area('swarm-goal-input').value, 'a draft given as a property').toBe(FIX_DRAFT.goal);
    expect(input('swarm-base').value, 'its base').toBe(COMMIT);
    await rendered!.unmount();
    await mount();
    expect(area('swarm-goal-input').value, 'no draft, no goal').toBe('');
  });
});

it('keeps JSON selected when the form would change the tool restriction', async () => {
  await mount();
  await fillMinimal();
  await mouseDown(byId('swarm-tab-json')!);
  const definition = JSON.parse(area('swarm-json').value);
  definition.agents[0].tools = { available: [] };
  await setValue(area('swarm-json'), JSON.stringify(definition));
  await mouseDown(byId('swarm-tab-form')!);
  expect(byId('swarm-tab-json')?.getAttribute('aria-selected'), 'lossy conversion stays in JSON').toBe('true');
  await click(byId('swarm-start')!);
  expect(sentDefinition().definition['agents'], 'the empty tool set reaches the service').toMatchObject([{ tools: { available: [] } }]);
});

it('shows a failed opener and retries opening the created swarm', async () => {
  await mount({ layout_apply: { ok: false, error: { code: 'failed', message: 'Layout unavailable' } } });
  await fillMinimal();
  await click(byId('swarm-start')!);
  expect(onClose, 'the opener failure remains visible').not.toHaveBeenCalled();
  expect(document.body.textContent, 'the failure explains the created swarm').toContain('Layout unavailable');
  fake.respond('layout_apply', {});
  await click(byId('swarm-start')!);
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'swarm_start'), 'retry opens the existing swarm').toHaveLength(1);
});

it.each(['', 'A goal'])('returns an incomplete definition to the form: %s', async (goal) => {
  await mount();
  await setValue(area('swarm-goal-input'), goal);
  await mouseDown(byId('swarm-tab-json')!);
  await mouseDown(byId('swarm-tab-form')!);
  expect(byId('swarm-tab-form')?.getAttribute('aria-selected'), 'an incomplete form can be edited').toBe('true');
  expect(area('swarm-goal-input').value, 'the goal is retained').toBe(goal);
});

it('opens a scratch definition with an implicit review share in the form', async () => {
  await mount();
  await mouseDown(byId('swarm-tab-json')!);
  await setValue(area('swarm-json'), JSON.stringify({ version: 1, goal: 'Check the retry policy', budget: { usdTotal: 3 }, agents: [
    { name: 'worker', workspace: 'scratch', prompt: 'Check' },
    { name: 'helper', workspace: 'scratch', role: 'mechanical', prompt: 'Help' },
    { name: 'review', workspace: 'scratch', role: 'reviewer', stage: 1, prompt: 'Review' },
  ] }));
  await mouseDown(byId('swarm-tab-form')!);
  expect(byId('swarm-tab-form')?.getAttribute('aria-selected'), 'equivalent defaults permit the form').toBe('true');
});


it('starts one swarm while its request waits', async () => {
  let finish!: (value: unknown) => void;
  await mount({ swarm_start: () => new Promise(resolve => { finish = resolve; }) });
  await fillMinimal();
  const form = document.querySelector('form')!;
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'swarm_start'), 'one request waits for its answer').toHaveLength(1);
  await act(async () => finish({ ok: false, error: { code: 'refused', message: 'Cannot start swarm' } }));
  expect(area('swarm-goal-input').value, 'the goal survives refusal').not.toBe('');
  fake.respond('swarm_start', { swarmId: 'sw1' });
  await click(byId('swarm-start')!);
  expect(onClose, 'the retry opens the swarm').toHaveBeenCalledTimes(1);
});
