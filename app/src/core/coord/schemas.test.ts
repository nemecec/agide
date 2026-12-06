import { describe, expect, it } from 'vitest';
import { builtinDefinition, DEFAULT_BUILTINS } from './builtins';
import { messageAddressSchema, messageReadInput, messageSendInput, resourceAcquireInput, resourceDefinitionInputSchema, resourceReorderInput } from './schemas';
import { BUILTIN_RESOURCES, LEASE_ID_PATTERN, MESSAGE_ID_PATTERN, RESOURCE_ID_PATTERN } from './types';

const exclusive = { id: 'e2e-desktop', title: 'Desktop', kind: 'exclusive' };
const counted = { id: 'runs', title: 'Container runs', kind: 'counted', unit: 'count', capacity: 2 };

describe('resource definitions', () => {
  it('fills the defaults of the record', () => {
    expect(resourceDefinitionInputSchema.parse(exclusive), 'an exclusive resource').toEqual({
      ...exclusive,
      measure: { source: 'none' },
      defaultHoldMinutes: 30,
      maxHoldMinutes: 120,
      idleReleaseMinutes: 5,
      yieldGraceMinutes: 2,
      folderId: null,
    });
    expect(resourceDefinitionInputSchema.safeParse(counted).success, 'a counted resource with a capacity').toBe(true);
    expect(resourceDefinitionInputSchema.safeParse({ ...counted, capacity: undefined, unit: 'MiB', measure: { source: 'disk', folder: '/Volumes/data', floorMiB: 1024 } }).success, 'a measured disk').toBe(true);
    expect(resourceDefinitionInputSchema.safeParse({ ...exclusive, idleReleaseMinutes: null, yieldGraceMinutes: null }).success, 'no idle release and no grace').toBe(true);
  });

  it.each([
    ['an exclusive resource with a unit', { ...exclusive, unit: 'count' }],
    ['an exclusive resource with a capacity', { ...exclusive, capacity: 2 }],
    ['an exclusive resource with a maximum amount', { ...exclusive, maxAmount: 2 }],
    ['a measured exclusive resource', { ...exclusive, measure: { source: 'disk', folder: '/x', floorMiB: 1 } }],
    ['a counted resource without a unit', { ...counted, unit: undefined }],
    ['a counted resource without a capacity or a measure', { ...counted, capacity: undefined }],
    ['a measured resource with a capacity', { ...counted, unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 100 } }],
    ['a disk counted in processes', { ...counted, capacity: undefined, measure: { source: 'disk', folder: '/x', floorMiB: 1 } }],
    ['the measure of app-agents', { ...counted, capacity: undefined, measure: { source: 'app-started' } }],
    ['a default hold above the maximum', { ...exclusive, defaultHoldMinutes: 60, maxHoldMinutes: 30 }],
    ['a relative disk folder', { ...counted, capacity: undefined, unit: 'MiB', measure: { source: 'disk', folder: 'x', floorMiB: 1 } }],
    ['an id with an upper-case letter', { ...exclusive, id: 'Desktop' }],
    ['a title of 61 characters', { ...exclusive, title: 't'.repeat(61) }],
    ['advice of 501 characters', { ...exclusive, advice: 'a'.repeat(501) }],
    ['a grace of 61 minutes', { ...exclusive, yieldGraceMinutes: 61 }],
    ['an unknown key', { ...exclusive, owner: 'me' }],
  ])('refuses %s', (_name, input) => {
    expect(resourceDefinitionInputSchema.safeParse(input).success, 'refused').toBe(false);
  });

  it('builds the built-ins of the record, each valid by the rules of the table', () => {
    expect(BUILTIN_RESOURCES, 'the built-in ids').toEqual(['disk-home', 'app-agents', 'docker-disk']);
    expect(DEFAULT_BUILTINS, 'docker-disk waits for the user').toEqual(['disk-home', 'app-agents']);
    expect(builtinDefinition('disk-home', '/home/u', 0), 'free disk of the home volume').toMatchObject({ kind: 'counted', unit: 'MiB', maxAmount: 20_480, measure: { source: 'disk', folder: '/home/u', floorMiB: 3072 }, builtin: true, rank: 0 });
    expect(builtinDefinition('app-agents', '/home/u', 1), 'the app-started count').toMatchObject({ kind: 'counted', unit: 'count', measure: { source: 'app-started' } });
    expect(builtinDefinition('docker-disk', '/home/u', 2).measure, "Docker's disk").toEqual({ source: 'docker-disk', limitMiB: 51_200 });
    for (const id of BUILTIN_RESOURCES) expect(builtinDefinition(id, '/home/u', 0).id, 'the id').toMatch(RESOURCE_ID_PATTERN);
  });
});

describe('tool inputs', () => {
  it('takes a set of parts with a reason, each resource once and at most eight', () => {
    expect(resourceAcquireInput.parse({ parts: [{ resourceId: 'e2e-desktop' }], reason: 'e2e run' }).parts, 'the amount defaults to 1').toEqual([{ resourceId: 'e2e-desktop', amount: 1 }]);
    expect(resourceAcquireInput.safeParse({ parts: [{ resourceId: 'a' }, { resourceId: 'a' }], reason: 'x' }).success, 'a resource twice').toBe(false);
    expect(resourceAcquireInput.safeParse({ parts: Array.from({ length: 9 }, (_, index) => ({ resourceId: `r${index}` })), reason: 'x' }).success, 'nine parts').toBe(false);
    expect(resourceAcquireInput.safeParse({ parts: [], reason: 'x' }).success, 'no part').toBe(false);
    expect(resourceAcquireInput.safeParse({ parts: [{ resourceId: 'a' }], reason: 'r'.repeat(141) }).success, 'a long reason').toBe(false);
    expect(resourceAcquireInput.safeParse({ parts: [{ resourceId: 'a' }], reason: 'x', waitSeconds: 116 }).success, 'a wait above 115').toBe(false);
  });

  it('takes the three address forms and the limits of a message', () => {
    expect(messageAddressSchema.safeParse({ session: 's1' }).success, 'a session').toBe(true);
    expect(messageAddressSchema.safeParse({ swarm: 'sw', role: 'worker' }).success, 'a swarm role').toBe(true);
    expect(messageAddressSchema.safeParse({ replyTo: 'msg_1' }).success, 'a reply').toBe(true);
    expect(messageAddressSchema.safeParse({ session: 's1', swarm: 'sw' }).success, 'two forms at once').toBe(false);
    expect(messageSendInput.safeParse({ to: { session: 's1' }, subject: 's'.repeat(141), body: '' }).success, 'a long subject').toBe(false);
    expect(messageSendInput.safeParse({ to: { session: 's1' }, subject: 'x', body: 'b'.repeat(4001) }).success, 'a long body').toBe(false);
    expect(messageReadInput.parse({}), 'the read defaults').toEqual({ limit: 20, waitSeconds: 0 });
    expect(messageReadInput.safeParse({ limit: 21 }).success, 'more than 20').toBe(false);
    expect(resourceReorderInput.safeParse({ resourceIds: ['a', 'a'] }).success, 'an order with a repeat').toBe(false);
  });

  it('describes the ids the app makes', () => {
    expect('lease_0f8fad5b-d9cb-469f-a165-70867728950e', 'a lease id').toMatch(LEASE_ID_PATTERN);
    expect('msg_0f8fad5b-d9cb-469f-a165-70867728950e', 'a message id').toMatch(MESSAGE_ID_PATTERN);
    expect('lease_x', 'not a lease id').not.toMatch(LEASE_ID_PATTERN);
  });
});
