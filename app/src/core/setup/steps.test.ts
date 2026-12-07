import { describe, expect, it } from 'vitest';
import { MESSAGE_MAX } from '../inbox/types';
import { planSeeding, planStep } from './plan';
import { buildReminder } from './reminders';
import { computeSteps, loginRepostDue, STEP_TABLE, type StepInputs } from './steps';
import { STEP_IDS, type StepId } from './types';

const isolated = { mode: 'isolated' } as const;
const seeded = { seededAt: '2026-12-07T10:00:00.000Z' };
const directory = { mode: 'directory', path: '/p/claude' } as const;
const baseSettings = { tools: isolated, claudeConfig: directory } as const;
const inputs = (change: Partial<Omit<StepInputs, 'settings'>> & { settings?: Partial<StepInputs['settings']> } = {}): StepInputs => ({
  state: {},
  checks: {},
  reminders: {},
  leaves: {},
  ...change,
  settings: { ...baseSettings, ...change.settings },
});
const stateOf = (input: StepInputs, id: StepId): string | undefined => computeSteps(input).steps.find((step) => step.id === id)?.state;

describe('the step table', () => {
  it('lists the steps in the order of the record and marks login and git as required', () => {
    expect(STEP_TABLE.map((step) => step.id), 'order').toEqual([...STEP_IDS]);
    expect(STEP_TABLE.filter((step) => step.required).map((step) => step.id), 'required steps').toEqual(['login', 'git']);
  });
});

describe('computeSteps', () => {
  it('reports no setup for a profile with the tool credentials of the environment', () => {
    expect(computeSteps(inputs({ settings: { tools: { mode: 'inherit' } } })), 'not needed').toEqual({ needed: false, steps: [], allSet: true });
  });

  it('reads every step as open before the first seeding', () => {
    const status = computeSteps(inputs());
    expect(status.steps.map((step) => step.state), 'all open').toEqual(['open', 'open', 'open', 'open', 'open']);
    expect(status.allSet, 'required steps are not done').toBe(false);
  });

  it('reads done from the checks and the settings', () => {
    const input = inputs({
      settings: { tools: { mode: 'isolated', git: { userName: 'A', userEmail: 'a@b.test' }, ssh: { agentSocket: '/s', publicKeyFile: '/k' } } },
      state: { copy: { appliedAt: '2026-12-07T10:05:00.000Z', source: '/x' } },
      checks: { login: { ok: true, detail: 'Signed in.' }, github: { ok: true } },
    });
    const status = computeSteps(input);
    expect(status.steps.map((step) => step.state), 'everything done').toEqual(['done', 'done', 'done', 'done', 'done']);
    expect(status.allSet, 'allSet').toBe(true);
    expect(status.steps[0]?.detail, 'detail of the login check').toBe('Signed in.');
  });

  it('is allSet when only the required steps are done', () => {
    const status = computeSteps(inputs({ settings: { tools: { mode: 'isolated', git: { userName: 'A', userEmail: 'a@b.test' } } }, checks: { login: { ok: true } } }));
    expect(status.allSet, 'optional steps do not count').toBe(true);
    expect(status.steps.filter((step) => step.state !== 'done').map((step) => step.id), 'optional steps stay open').toEqual(['copy', 'github', 'ssh']);
  });

  it('reads a seeded step as open while its reminder is open and as skipped without one', () => {
    const open = inputs({ state: seeded, reminders: { copy: { open: { id: 'i1' }, latest: { id: 'i1' } } }, leaves: { copy: 'n1' }, folderId: 'f' });
    const status = computeSteps(open);
    expect(status.steps.find((step) => step.id === 'copy'), 'open reminder: open with its ids').toMatchObject({ state: 'open', itemId: 'i1', leafId: 'n1' });
    expect(status.folderId, 'folder id passes through').toBe('f');
    expect(stateOf(open, 'ssh'), 'no reminder after seeding').toBe('skipped');
    expect(stateOf(inputs({ state: seeded, reminders: { ssh: { latest: { id: 'i2', resolution: 'dismissed' } } } }), 'ssh'), 'dismissed reminder').toBe('skipped');
  });

  it('keeps a step done by an earlier acted reminder done until its check ran', () => {
    const acted = { login: { latest: { id: 'i', resolution: 'acted' as const } }, github: { latest: { id: 'j', resolution: 'acted' as const } } };
    const input = inputs({ state: seeded, reminders: acted });
    expect([stateOf(input, 'login'), stateOf(input, 'github')], 'no check yet').toEqual(['done', 'done']);
    expect(stateOf({ ...input, checks: { login: { ok: false } } }, 'login'), 'a failing check overrides').toBe('open');
  });

  it('reads a lost GitHub sign-in as skipped, not open', () => {
    const input = inputs({ state: seeded, checks: { github: { ok: false } }, reminders: { github: { latest: { id: 'j', resolution: 'acted' } } } });
    expect(stateOf(input, 'github'), 'only the login comes back').toBe('skipped');
  });
});

describe('the copy step of a profile that uses the CLI folder', () => {
  const cli = { claudeConfig: { mode: 'cli-default' } } as const;

  it('does not exist: not in the status, not in allSet, no leaf and no reminder planned', () => {
    const status = computeSteps(inputs({ settings: cli, checks: { login: { ok: true } }, state: seeded }));
    expect(status.steps.map((step) => step.id), 'the other steps stay').toEqual(['login', 'git', 'github', 'ssh']);
    const required = computeSteps(inputs({ settings: { ...cli, tools: { mode: 'isolated', git: { userName: 'A', userEmail: 'a@b.test' } } }, checks: { login: { ok: true } } }));
    expect(required.allSet, 'the required steps decide').toBe(true);
    expect(planSeeding(computeSteps(inputs({ settings: cli }))), 'nothing is planned for copy').toEqual({ createFolder: true, createLeaves: ['login', 'git', 'github', 'ssh'], postReminders: ['login', 'git', 'github', 'ssh'] });
  });

  it('does not exist for a copy record either: the record of an earlier folder does not bring the step back', () => {
    const status = computeSteps(inputs({ settings: cli, state: { copy: { appliedAt: '2026-12-07T10:05:00.000Z', source: '/x' } } }));
    expect(status.steps.some((step) => step.id === 'copy'), 'no copy step').toBe(false);
  });
});

describe('planStep', () => {
  const seededInputs = (change: Partial<Parameters<typeof inputs>[0]> = {}): StepInputs => inputs({ state: seeded, folderId: 'f', leaves: { login: 'a', git: 'b', copy: 'c', github: 'd', ssh: 'e' }, ...change });

  it('plans the reminder of one skipped step and nothing for the others', () => {
    const status = computeSteps(seededInputs());
    expect(planStep(status, 'github'), 'only github').toEqual({ createFolder: false, createLeaves: [], postReminders: ['github'] });
  });

  it('plans the leaf and the folder of a step whose leaf is gone, and no reminder when one is open', () => {
    const status = computeSteps(inputs({ state: seeded, reminders: { ssh: { open: { id: 'i' }, latest: { id: 'i' } } } }));
    expect(planStep(status, 'ssh'), 'folder, leaf, no reminder').toEqual({ createFolder: true, createLeaves: ['ssh'], postReminders: [] });
  });

  it('plans a leaf but no reminder for a step that is done, and nothing for a step that does not exist', () => {
    const done = computeSteps(inputs({ state: seeded, checks: { login: { ok: true } }, folderId: 'f' }));
    expect(planStep(done, 'login'), 'done: leaf only').toEqual({ createFolder: false, createLeaves: ['login'], postReminders: [] });
    const cli = computeSteps(inputs({ settings: { claudeConfig: { mode: 'cli-default' } } }));
    expect(planStep(cli, 'copy'), 'no such step').toEqual({ createFolder: false, createLeaves: [], postReminders: [] });
  });
});

describe('loginRepostDue', () => {
  const base = inputs({ state: seeded, checks: { login: { ok: false } }, reminders: { login: { latest: { id: 'i', resolution: 'acted' } } } });
  it('holds for a failing check after an acted reminder with none open', () => {
    expect(loginRepostDue(base), 'lost sign-in').toBe(true);
    expect(stateOf(base, 'login'), 'the step reads as open at once').toBe('open');
  });

  it('does not hold for an unknown check, a passing check, an open reminder, a dismissed reminder or an unseeded profile', () => {
    expect(loginRepostDue({ ...base, checks: {} }), 'no check yet').toBe(false);
    expect(loginRepostDue({ ...base, checks: { login: { ok: true } } }), 'passing check').toBe(false);
    expect(loginRepostDue({ ...base, reminders: { login: { open: { id: 'i' }, latest: { id: 'i', resolution: 'acted' } } } }), 'a reminder is open').toBe(false);
    expect(loginRepostDue({ ...base, reminders: { login: { latest: { id: 'i', resolution: 'dismissed' } } } }), 'the user dismissed it').toBe(false);
    expect(loginRepostDue({ ...base, state: {} }), 'not seeded').toBe(false);
  });
});

describe('planSeeding', () => {
  it('plans the folder, every leaf and every reminder for a first pass', () => {
    const plan = planSeeding(computeSteps(inputs()));
    expect(plan, 'everything for every step').toEqual({ createFolder: true, createLeaves: [...STEP_IDS], postReminders: [...STEP_IDS] });
  });

  it('plans nothing for done steps and nothing for a step that has its leaf and reminder', () => {
    const status = computeSteps(
      inputs({
        settings: { tools: { mode: 'isolated', git: { userName: 'A', userEmail: 'a@b.test' } } },
        state: seeded,
        checks: { login: { ok: true } },
        folderId: 'f',
        leaves: { copy: 'n1' },
        reminders: { copy: { open: { id: 'i1' }, latest: { id: 'i1' } } },
      }),
    );
    expect(planSeeding(status), 'github and ssh need their leaves and reminders').toEqual({ createFolder: false, createLeaves: ['github', 'ssh'], postReminders: ['github', 'ssh'] });
  });

  it('plans reminders for skipped steps that still have their leaf', () => {
    const status = computeSteps(inputs({ state: seeded, folderId: 'f', leaves: { login: 'a', git: 'b', copy: 'c', github: 'd', ssh: 'e' } }));
    expect(planSeeding(status), 'skipped steps get their reminder back, no leaf or folder').toEqual({ createFolder: false, createLeaves: [], postReminders: [...STEP_IDS] });
  });

  it('plans nothing for a profile without setup', () => {
    expect(planSeeding(computeSteps(inputs({ settings: { tools: { mode: 'inherit' } } }))), 'nothing').toEqual({ createFolder: false, createLeaves: [], postReminders: [] });
  });
});

describe('buildReminder', () => {
  it('builds the low app reminder of a step with the leaf as its link', () => {
    expect(buildReminder('git', 'leaf-1'), 'fields of 0052 section 4').toEqual({
      folderId: null,
      kind: 'reminder',
      urgency: 'low',
      source: 'app',
      origin: 'setup',
      linkNodeId: 'leaf-1',
      message: 'Set the git identity',
      details: 'Name and e-mail address that the commits of this profile carry.',
      textAuthor: 'app',
      payload: { step: 'git' },
      dedupeKey: 'setup:git',
    });
  });

  it('keeps every message within the limit and every text to plain ASCII prose', () => {
    for (const step of STEP_IDS) {
      for (const again of [false, true]) {
        const item = buildReminder(step, 'n', { again });
        expect(item.message.length, `${step} message length`).toBeLessThanOrEqual(MESSAGE_MAX);
        expect(`${item.message} ${item.details}`, `${step} text is printable ASCII`).toMatch(/^[\x20-\x7e]+$/);
      }
    }
  });

  it('words the lost sign-in as a new reminder for the login only', () => {
    expect(buildReminder('login', 'n', { again: true }).message, 'login again').toBe('Sign in to Claude again');
    expect(buildReminder('github', 'n', { again: true }).message, 'other steps ignore the flag').toBe('Sign in to GitHub');
  });
});
