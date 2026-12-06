import { describe, expect, it } from 'vitest';
import { builtinDefinition } from '../../../../core/coord/builtins';
import { definition } from '../../coord/testing/fakeCoordBackend';
import { BUILTIN_ID_WORDS, changesOf, definitionOf, definitionSummary, editable, emptyForm, formOf, issueMessage, moved, type DefinitionForm } from './definitionModel';

const form = (over: Partial<DefinitionForm> = {}): DefinitionForm => ({ ...emptyForm(), id: 'e2e-desktop', title: 'E2E desktop', ...over });

describe('a definition from the form', () => {
  it('sends an exclusive resource without a unit, a capacity, a maximum or a measure', () => {
    const { input, errors } = definitionOf(form({ capacity: '4', maxAmount: '2', unit: 'MiB', measure: 'disk', advice: '  Acquire before pnpm e2e  ' }));
    expect(errors, 'no message').toEqual({});
    expect(input, 'the definition').toEqual({
      id: 'e2e-desktop',
      title: 'E2E desktop',
      kind: 'exclusive',
      measure: { source: 'none' },
      advice: 'Acquire before pnpm e2e',
      defaultHoldMinutes: 30,
      maxHoldMinutes: 120,
      idleReleaseMinutes: 5,
      yieldGraceMinutes: 2,
      folderId: null,
    });
  });

  it('sends a counted resource with a fixed capacity in its unit, and a measured one in MiB without a capacity', () => {
    expect(definitionOf(form({ kind: 'counted', unit: 'count', capacity: '3', maxAmount: '1' })).input, 'a fixed capacity').toMatchObject({ kind: 'counted', unit: 'count', capacity: 3, maxAmount: 1, measure: { source: 'none' } });
    const measured = definitionOf(form({ kind: 'counted', unit: 'count', capacity: '3', measure: 'disk', folder: ' /Volumes/scratch ', floorMiB: '2048' })).input;
    expect(measured, 'a measured disk').toMatchObject({ unit: 'MiB', measure: { source: 'disk', folder: '/Volumes/scratch', floorMiB: 2048 } });
    expect(measured, 'no capacity for a measured resource').not.toHaveProperty('capacity');
    expect(definitionOf(form({ kind: 'counted', measure: 'docker-disk', limitMiB: '40960' })).input?.measure, 'Docker').toEqual({ source: 'docker-disk', limitMiB: 40_960 });
  });

  it('sends null for never released for idleness and for no grace, and the folder that limits it', () => {
    const { input } = definitionOf(form({ idleNever: true, idleReleaseMinutes: 'x', graceNone: true, yieldGraceMinutes: '', folderId: 'f1' }));
    expect(input, 'the nullable fields').toMatchObject({ idleReleaseMinutes: null, yieldGraceMinutes: null, folderId: 'f1' });
  });

  it('says a typed value that is not a whole number before the schema runs', () => {
    const { input, errors } = definitionOf(form({ defaultHoldMinutes: '1.5', maxHoldMinutes: 'ten', yieldGraceMinutes: '-' }));
    expect(input, 'nothing is sent').toBeUndefined();
    expect(errors, 'each field').toEqual({ defaultHoldMinutes: 'A whole number', maxHoldMinutes: 'A whole number', yieldGraceMinutes: 'A whole number' });
  });

  it('shows the messages of the contract’s schema at their fields', () => {
    expect(definitionOf(form({ id: 'E2E desktop', title: '' })).errors, 'the id rule and an empty title').toEqual({ id: 'A lower-case id of up to 32 letters, digits and dashes, starting with a letter', title: 'Required' });
    expect(definitionOf(form({ kind: 'counted', capacity: '' })).errors, 'a fixed capacity is needed').toEqual({ capacity: 'A counted resource that nothing measures has a capacity' });
    expect(definitionOf(form({ defaultHoldMinutes: '200', maxHoldMinutes: '100' })).errors, 'the default above the maximum').toEqual({ defaultHoldMinutes: 'The default hold is not above the maximum' });
    expect(definitionOf(form({ idleReleaseMinutes: '0', yieldGraceMinutes: '61' })).errors, 'the bounds').toEqual({ idleReleaseMinutes: 'At least 1', yieldGraceMinutes: 'At most 60' });
    expect(definitionOf(form({ kind: 'counted', measure: 'disk', folder: 'relative', floorMiB: '-1' })).errors, 'the parts of the measure').toEqual({ folder: 'A full path that starts with /', floorMiB: 'At least 0' });
    expect(definitionOf(form({ title: 'x'.repeat(61) })).errors, 'a long title').toEqual({ title: 'At most 60 characters' });
  });

  it('refuses the id of a built-in for a new resource and keeps it for an edit', () => {
    const docker = form({ id: 'docker-disk', kind: 'counted', measure: 'docker-disk', limitMiB: '1024' });
    expect(definitionOf(docker), 'a new resource').toEqual({ errors: { id: BUILTIN_ID_WORDS } });
    expect(definitionOf(form({ id: ' disk-home ' })).errors.id, 'with spaces around it').toBe(BUILTIN_ID_WORDS);
    expect(definitionOf(docker, 'edit').input, 'the edit of the built-in').toMatchObject({ id: 'docker-disk' });
  });

  it('words the issues of the schema for the form', () => {
    expect(issueMessage({ code: 'too_small', origin: 'number', minimum: 1, message: '', path: [] }), 'a number too small').toBe('At least 1');
    expect(issueMessage({ code: 'too_big', origin: 'string', maximum: 500, message: '', path: [] }), 'a text too long').toBe('At most 500 characters');
    expect(issueMessage({ code: 'invalid_type', expected: 'int', message: '', path: [] }), 'not whole').toBe('A whole number');
    expect(issueMessage({ code: 'custom', message: 'an exclusive resource has no unit', path: [] }), 'a rule of the contract').toBe('An exclusive resource has no unit');
    expect(issueMessage({ code: 'custom', message: '', path: [] }), 'no message').toBe('');
  });
});

describe('an edit', () => {
  it('fills the form from a stored definition and sends back the same definition unchanged', () => {
    const stored = definition({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 4, maxAmount: 2, advice: 'one each', idleReleaseMinutes: null, yieldGraceMinutes: 3, folderId: 'f2' });
    const filled = formOf(stored);
    expect(filled, 'the form').toMatchObject({ capacity: '4', maxAmount: '2', advice: 'one each', idleNever: true, idleReleaseMinutes: '5', graceNone: false, yieldGraceMinutes: '3', folderId: 'f2' });
    const { input } = definitionOf(filled);
    expect(input, 'checked').toBeDefined();
    expect(changesOf(stored, input!), 'nothing changed').toEqual({});
  });

  it('sends only the fields that changed, with null for a maximum or an advice that is gone', () => {
    const stored = definition({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 4, maxAmount: 2, advice: 'one each' });
    const { input } = definitionOf({ ...formOf(stored), capacity: '6', maxAmount: '', advice: '', title: 'Test runs' });
    expect(changesOf(stored, input!), 'the changes').toEqual({ title: 'Test runs', capacity: 6, maxAmount: null, advice: null });
  });

  it('changes the floor of the built-in disk and keeps what measures it', () => {
    const stored = builtinDefinition('disk-home', '/home/u', 0);
    const filled = formOf(stored);
    expect(filled, 'the measured disk').toMatchObject({ kind: 'counted', measure: 'disk', folder: '/home/u', floorMiB: '3072', maxAmount: '20480' });
    const { input } = definitionOf({ ...filled, floorMiB: '4096' }, 'edit');
    expect(changesOf(stored, input!), 'the measure with the new floor').toEqual({ measure: { source: 'disk', folder: '/home/u', floorMiB: 4096 } });
    expect(formOf(builtinDefinition('docker-disk', '', 1)).limitMiB, 'Docker’s limit').toBe('51200');
  });

  it('lets the user edit every definition but the count of app-started agents', () => {
    expect(editable(builtinDefinition('app-agents', '', 0)), 'read only').toBe(false);
    expect(editable(builtinDefinition('disk-home', '/h', 0)), 'the floor can change').toBe(true);
  });
});

describe('the settings table', () => {
  it('says what each definition is in one line', () => {
    const titles = (folderId: string): string | undefined => (folderId === 'f1' ? 'Project' : undefined);
    expect(definitionSummary(definition({ id: 'd', title: 'D', kind: 'exclusive' }), titles), 'exclusive').toBe('One holder at a time');
    expect(definitionSummary(builtinDefinition('disk-home', '/home/u', 0), titles), 'disk').toBe('Free disk of /home/u, floor 3.0 GiB, at most 20.0 GiB per lease');
    expect(definitionSummary(builtinDefinition('docker-disk', '', 0), titles), 'Docker').toBe("Docker's disk use, limit 50.0 GiB");
    expect(definitionSummary(builtinDefinition('app-agents', '', 0), titles), 'app agents').toBe('Agents that Agide starts, read only');
    expect(definitionSummary(definition({ id: 'r', title: 'R', kind: 'counted', unit: 'count', capacity: 2, folderId: 'f1' }), titles), 'a fixed capacity in a folder').toBe('Capacity 2, sessions in Project');
    expect(definitionSummary(definition({ id: 'r', title: 'R', kind: 'counted', unit: 'count', folderId: 'gone' }), titles), 'a folder that is gone').toBe('Capacity 0, sessions in a folder that is gone');
  });

  it('moves a resource one place up or down and keeps the ends', () => {
    expect(moved(['a', 'b', 'c'], 'b', -1), 'up').toEqual(['b', 'a', 'c']);
    expect(moved(['a', 'b', 'c'], 'b', 1), 'down').toEqual(['a', 'c', 'b']);
    expect(moved(['a', 'b', 'c'], 'a', -1), 'the first stays').toEqual(['a', 'b', 'c']);
    expect(moved(['a', 'b', 'c'], 'c', 1), 'the last stays').toEqual(['a', 'b', 'c']);
    expect(moved(['a', 'b'], 'x', 1), 'an unknown id').toEqual(['a', 'b']);
  });
});
