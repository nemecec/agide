import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ZodType } from 'zod';
import { CommandRegistry } from '../commands/CommandRegistry';
import { checkParity } from '../commands/parity';
import { createAppEventBus } from '../events';
import { toolsFrom } from '../mcp/tools';
import { IMPORT_COMMANDS, registerImportCommands } from './commands';
import {
  IMPORT_RESULTS, importCandidateSchema, importCandidatesInput, importJobsChangedSchema, importLogInput, importPlaceSchema,
  importPreviewInput, importRowSchema, importRunInput, importSourceSchema, sessionLabelRemoveInput, sessionLabelSetInput, sessionRefsChangedSchema, sessionRefsFindInput,
} from './schemas';
import { DESKTOP_META_MAX_BYTES, IMPORT_COPY_MAX_BYTES, IMPORT_POLL_MS, IMPORT_BATCH_MAX, LABELS_PER_SESSION, PAGE, PARENT_DEPTH, PARENT_ENTRIES, REFS_PER_SESSION } from './types';

const sessionId = randomUUID();
const firstCursor = randomUUID() + '~';
const boundary = new Date(0).toISOString() + '|' + sessionId;
const item = { sourceId: 'source', sessionId };
const selection = { items: [item], targetProfileId: 'default' };
const labelEdit = { sessionId, ref: 'tools/demo#3', relation: 'review' };
const place = { placeId: 'default:claude', kind: 'folder', origin: 'default', path: '/fixture', enabled: true };
const source = { sourceId: 'source', kind: 'claude', folderName: 'fixture', sessionCount: 1, profileId: 'default',
  account: { email: 'mailbox', organization: 'example', accountUuid: randomUUID() } };
const candidate = { ...item, title: 'Topic', titleFrom: 'custom', cwd: '/fixture', cwdExists: true, gitBranch: 'main',
  entrypoint: 'cli', lastActiveAt: '2026-01-01T00:00:00Z', sizeBytes: 42, archived: false,
  account: { email: 'mailbox', organization: 'example' }, accountFrom: 'folder', maybeRunning: false,
  imports: [{ at: '2026-01-01T00:00:00Z', targetProfileId: 'default', state: 'imported' }] };
const row = { sourceSessionId: sessionId, sourceFolder: '/fixture', sourceEmail: 'mailbox', sourceOrg: 'example',
  sourceCwd: '/fixture', sourceTitle: 'Topic', targetProfile: 'default', newSessionId: sessionId, mode: 'fork',
  targetFolderId: 'folder', folderTitle: 'Imported', importId: 'job', state: 'failed', requestedAt: candidate.lastActiveAt,
  finishedAt: candidate.lastActiveAt, resultSessionId: sessionId, resultLeafId: 'leaf', error: 'copy_failed' };
const label = { refKind: 'pr', refKey: labelEdit.ref, relation: 'review', addedBy: 'user',
  inUserMessage: true, suppressed: false, firstSeenAt: candidate.lastActiveAt };
const labels = { labels: [label] };

const samples = {
  import_places_get: [{}, { places: [place] }],
  import_place_add: [{}, { place }],
  import_place_set: [{ placeId: place.placeId, enabled: false }, { place }],
  import_place_remove: [{ placeId: place.placeId }, { removed: true }],
  import_sources: [{}, { sources: [source] }],
  import_candidates: [{ sourceIds: ['source'], query: 'topic', hideImported: true, hideArchived: true, cursor: boundary }, { items: [candidate], firstCursor, cursor: firstCursor + boundary, next: firstCursor + boundary }],
  import_targets: [{}, { profiles: [{ id: 'default', name: 'Local', colour: '#123456', loginEmail: 'mailbox', own: true, unavailable: 'unreadable' }] }],
  import_preview: [selection, { warnings: [{ sessionId, kind: 'wide_cwd', detail: 'Home folder' }] }],
  import_run: [{ ...selection, mode: 'fork', newFolderTitle: 'Imported' }, { importIds: ['job'] }],
  import_stop: [{ importId: 'job' }, { stopped: false }],
  import_log: [{ cursor: 'a' }, { rows: [row], next: 'b' }],
  import_log_remove: [{ importIds: ['job'] }, { removed: 1 }],
  session_refs_find: [{ text: 'topic', ref: labelEdit.ref, relation: 'review' }, { leafIds: ['leaf'] }],
  session_labels_get: [{ sessionId }, labels],
  session_labels_open: [{ nodeId: 'leaf' }, { opened: true }],
  session_label_set: [labelEdit, labels],
  session_label_remove: [labelEdit, labels],
  session_label_add: [{ ref: labelEdit.ref, relation: 'review' }, { applied: true, ...labels }],
} as const;

// Change one field at a time, keeping its siblings valid so each refusal tests that field.
function* invalidValues(value: unknown, path: string): Generator<[string, unknown]> {
  if (typeof value === 'string') {
    yield [path + ' length', 'x'.repeat(4097)];
  } else if (Array.isArray(value)) {
    let limit = /\.(places|sources|sourceIds|profiles|imports|leafIds)$/.test(path) ? 20000 : 200;
    if (path.endsWith('.warnings')) limit = 12000;
    if (/^session_label\w* result\.labels$/.test(path)) limit = 2 * REFS_PER_SESSION;
    if (['import_preview input.items', 'import_run input.items', 'import_run result.importIds', 'import.jobs_changed.importIds'].includes(path)) limit = 2000;
    yield [path + ' length', Array(limit + 1).fill(value[0])];
    for (const [field, invalid] of invalidValues(value[0], path + '[0]')) yield [field, [invalid]];
  } else if (value !== null && typeof value === 'object') {
    yield [path + ' extra key', { ...value, extra: true }];
    for (const [key, child] of Object.entries(value)) {
      for (const [field, invalid] of invalidValues(child, path + '.' + key)) yield [field, { ...value, [key]: invalid }];
    }
  }
}

function checkShape(schema: ZodType, sample: unknown, name: string) {
  expect(schema.safeParse(sample).success, name + ' accepts the sample').toBe(true);
  for (const [field, invalid] of invalidValues(sample, name)) {
    expect(schema.safeParse(invalid).success, name + ' refuses ' + field).toBe(false);
  }
}

describe('import and label command contracts', () => {
  const registry = new CommandRegistry();
  registerImportCommands(registry);
  const agent = { kind: 'mcp', sessionId, folderId: 'folder' } as const;

  for (const id of Object.keys(samples) as (keyof typeof samples)[]) {
    it(id, async () => {
      const [input, result] = samples[id];
      const command = registry.get(id)!;
      expect(command, id + ' is registered').toBeDefined();
      expect(command.ui, id + ' UI binding').toEqual(id === 'session_labels_open' ? { menu: 'tree-node' } : false);
      expect(command.mcp, id + ' tool exposure').toBe(id === 'session_label_add');
      const asAgent = await registry.invoke(id, input, agent);
      if (id === 'session_label_add') {
        expect(asAgent, 'the agent reaches the tool, which reports its build state').toMatchObject({ ok: false, error: { code: 'not_built' } });
        expect(await registry.invoke(id, input, { kind: 'ui' }), 'only agents can add review labels').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
        expect(() => command.run(input, { caller: agent }), 'the agent handler reports its build state').toThrow(expect.objectContaining({ code: 'not_built' }));
      } else {
        expect(asAgent, id + ' is unavailable through MCP').toMatchObject({ ok: false, error: { code: 'not_found' } });
        expect(await registry.invoke(id, input, { kind: 'ui' }), id + ' reports its build state').toMatchObject({ ok: false, error: { code: 'not_built' } });
      }
      checkShape(command.input, input, id + ' input');
      checkShape(IMPORT_RESULTS[id], result, id + ' result');
    });
  }

  it('preserves the registry when import_run already has a handler', () => {
    const registry = new CommandRegistry();
    const existing = { ...IMPORT_COMMANDS.import_run, id: 'import_run', run: () => ({ importIds: [] }) };
    registry.register(existing);
    const register = vi.spyOn(registry, 'register');
    expect(() => registerImportCommands(registry), 'registration reports the occupied id').toThrow('command import_run is already registered');
    expect(register, 'a collision prevents every registration attempt').not.toHaveBeenCalled();
    expect(registry.list(), 'only the existing command is registered').toEqual([existing]);
    expect(registry.get('import_run'), 'the existing handler keeps its registration').toBe(existing);
  });

  it('lists the Labels menu with its exemption and unregisters the table', () => {
    const registry = new CommandRegistry();
    const off = registerImportCommands(registry);
    const report = checkParity(registry.list(), toolsFrom(registry).map(tool => tool.name));
    expect(report.missing, 'commands missing a tool or exemption').toEqual([]);
    expect(registry.get('session_labels_open')?.title, 'tree menu title').toBe('Labels…');
    expect(report.rows.map(row => row.id).sort(), 'registered command ids').toEqual(Object.keys(samples).sort());
    off();
    expect(registry.list(), 'commands after disposal').toEqual([]);
    const disposeFresh = registerImportCommands(registry);
    off();
    expect(registry.list().map(command => command.id).sort(), 'fresh commands survive stale disposal').toEqual(Object.keys(samples).sort());
    disposeFresh();
  });
});

it('keeps command limits and union results at the boundary', () => {
  const registry = new CommandRegistry();
  registerImportCommands(registry);
  const accepts = (id: keyof typeof samples, input: unknown) => registry.get(id)!.input.safeParse(input).success;
  expect(accepts('session_label_add', { ...samples.session_label_add[0], sessionId }), 'agent cannot choose a session').toBe(false);
  for (const relation of ['created', 'mentioned', 'removed', '']) {
    expect(accepts('session_label_add', { ref: labelEdit.ref, relation }), 'agent cannot add relation ' + (relation || 'empty')).toBe(false);
  }
  expect(accepts('session_label_add', samples.session_label_add[0]), 'the agent adds review').toBe(true);
  expect(accepts('import_run', { ...samples.import_run[0], items: [{ ...item, sessionId: '../outside' }] }), 'session id cannot leave the folder').toBe(false);
  expect(accepts('import_run', { ...samples.import_run[0], items: [{ ...item, sessionId: 'session_1' }] }), 'enqueue accepts safe session ids').toBe(true);
  expect(accepts('import_place_remove', { placeId: 'a'.repeat(129) }), 'place id length limit').toBe(false);
  expect(accepts('import_place_remove', { placeId: 'a'.repeat(128) }), 'place id at the length limit').toBe(true);
  expect(IMPORT_RESULTS.session_labels_get.safeParse({ labels: Array(2 * REFS_PER_SESSION + 1).fill(label) }).success, 'stored reference ceiling').toBe(false);
  expect(IMPORT_RESULTS.session_labels_get.safeParse({ labels: Array(2 * REFS_PER_SESSION).fill(label) }).success, 'stored reference ceiling holds').toBe(true);
  expect(IMPORT_RESULTS.session_label_add.safeParse({ applied: true, labels: Array(21).fill(label) }).success, 'response can include labels added by the user').toBe(true);
  expect(IMPORT_RESULTS.import_candidates.safeParse({ firstCursor, cursor: firstCursor, items: [{ ...candidate, titleFrom: 'prompt', title: 'x'.repeat(121) }] }).success, 'first prompt title limit').toBe(false);
  expect(IMPORT_RESULTS.import_candidates.safeParse({ firstCursor, cursor: firstCursor, items: [{ ...candidate, recordedCwd: candidate.cwd }] }).success, 'the recorded directory stays out of a page').toBe(false);
  expect(IMPORT_RESULTS.import_places_get.safeParse({ places: [{ ...place, removed: true }] }).success, 'removed places stay out of the list').toBe(false);
  checkShape(IMPORT_RESULTS.import_place_add, { cancelled: true }, 'cancelled picker');
  checkShape(IMPORT_RESULTS.session_label_add, { applied: false, access: 'pending', requestId: 'request' }, 'label proposal');
  for (const reason of ['not_a_reference', 'cap_reached', 'removed_by_user']) {
    checkShape(IMPORT_RESULTS.session_label_add, { applied: false, reason }, 'label refusal');
  }
});

it('exports the limits used by discovery, import jobs and label writers', () => {
  expect({ IMPORT_POLL_MS, PARENT_DEPTH, PARENT_ENTRIES, PAGE, IMPORT_BATCH_MAX, DESKTOP_META_MAX_BYTES, IMPORT_COPY_MAX_BYTES, REFS_PER_SESSION, LABELS_PER_SESSION }, 'shared import limits')
    .toEqual({ IMPORT_POLL_MS: 2000, PARENT_DEPTH: 3, PARENT_ENTRIES: 20000, PAGE: 200, IMPORT_BATCH_MAX: 2000, DESKTOP_META_MAX_BYTES: 1048576, IMPORT_COPY_MAX_BYTES: 268435456, REFS_PER_SESSION: 200, LABELS_PER_SESSION: 20 });
});

it('delivers only the job ids or the session id on the app bus', () => {
  const bus = createAppEventBus();
  const jobs = { type: 'import.jobs_changed', importIds: ['job'] } as const;
  const refs = { type: 'sessionrefs.changed', sessionId } as const;
  checkShape(importJobsChangedSchema, jobs, jobs.type);
  checkShape(sessionRefsChangedSchema, refs, refs.type);
  for (const value of ['/fixture/session', 'private text', 'account' + '@' + 'example.test']) {
    expect(importJobsChangedSchema.safeParse({ ...jobs, importIds: [value] }).success, 'job event refuses private data in an id').toBe(false);
    expect(sessionRefsChangedSchema.safeParse({ ...refs, sessionId: value }).success, 'reference event refuses private data in an id').toBe(false);
  }
  const seen: unknown[] = [];
  bus.on(jobs.type, event => seen.push(event.importIds));
  bus.on(refs.type, event => seen.push(event.sessionId));
  bus.emit(importJobsChangedSchema.parse(jobs));
  bus.emit(sessionRefsChangedSchema.parse(refs));
  expect(seen, 'payloads received by the typed subscribers').toEqual([['job'], sessionId]);
});

it('counts code points in a prompt title', () => {
  for (const [length, expected] of [[120, true], [121, false]] as const) {
    const title = '🌱'.repeat(length);
    expect(importCandidateSchema.safeParse({ ...candidate, title, titleFrom: 'prompt' }).success, length + ' prompt characters').toBe(expected);
  }
  expect(importCandidateSchema.safeParse({ ...candidate, title: 'a'.repeat(4096) }).success, 'full custom title').toBe(true);
});

it('accepts each import mode, state and error', () => {
  for (const mode of ['fork', 'in-place']) {
    expect(importRunInput.safeParse({ ...selection, mode }).success, 'enqueue mode ' + mode).toBe(true);
    expect(importRowSchema.safeParse({ ...row, mode }).success, 'stored mode ' + mode).toBe(true);
  }
  for (const state of ['pending', 'running', 'imported', 'failed', 'cancelled']) {
    expect(importRowSchema.safeParse({ ...row, state }).success, 'stored state ' + state).toBe(true);
    const imports = [{ ...candidate.imports[0], state }];
    expect(importCandidateSchema.safeParse({ ...candidate, imports }).success, 'candidate history ' + state).toBe(true);
  }
  for (const error of ['not_found', 'folder_gone', 'folder_depth_limit', 'folder_refused', 'folder_in_app_data', 'already_in_target', 'source_changed', 'too_large', 'link_refused', 'unavailable_target', 'invalid_id', 'copy_failed']) {
    expect(importRowSchema.safeParse({ ...row, error }).success, 'stored error ' + error).toBe(true);
  }
});

it('accepts an existing folder or a new folder title for an import', () => {
  for (const destination of [{ folderId: 'folder' }, { newFolderTitle: 'Imported' }]) {
    const input = { ...selection, mode: 'fork', ...destination };
    expect(importRunInput.safeParse(input), 'enqueue preserves ' + Object.keys(destination)[0]).toMatchObject({ success: true, data: input });
  }
});

it('returns a Jira label for a session', () => {
  const result = { labels: [{ ...label, refKind: 'jira', refKey: 'AB-3', relation: 'mentioned' }] };
  expect(IMPORT_RESULTS.session_labels_get.safeParse(result), 'labels include the mentioned Jira ticket').toMatchObject({ success: true, data: result });
});

it('accepts import data with optional fields omitted', () => {
  const { profileId, account, ...bareSource } = source;
  const { organization, ...bareAccount } = account;
  const { gitBranch, archived, account: candidateAccount, ...bareCandidate } = candidate;
  const { sourceEmail, sourceOrg, targetFolderId, folderTitle, finishedAt, resultSessionId, resultLeafId, error, ...bareRow } = row;
  const { query, cursor, ...bareSearch } = samples.import_candidates[0];
  const { loginEmail, unavailable, ...bareTarget } = samples.import_targets[1].profiles[0];
  expect(importPlaceSchema.safeParse(place).success, 'place without removal marker').toBe(true);
  expect(importSourceSchema.safeParse(bareSource).success, 'source without profile or account').toBe(true);
  expect(importSourceSchema.safeParse({ ...bareSource, account: bareAccount }).success, 'source account without organization').toBe(true);
  expect(importCandidateSchema.safeParse(bareCandidate).success, 'candidate without branch, archive flag or account').toBe(true);
  expect(importCandidateSchema.safeParse({ ...bareCandidate, account: { email: candidateAccount.email } }).success, 'candidate account without organization').toBe(true);
  expect(importRowSchema.safeParse(bareRow).success, 'row with only required fields').toBe(true);
  expect(importCandidatesInput.safeParse(bareSearch).success, 'search without query or cursor').toBe(true);
  expect(importLogInput.safeParse({}).success, 'log without cursor').toBe(true);
  expect(IMPORT_RESULTS.import_candidates.safeParse({ firstCursor, cursor: firstCursor, items: [bareCandidate] }).success, 'last candidate page').toBe(true);
  expect(IMPORT_RESULTS.import_log.safeParse({ rows: [bareRow] }).success, 'last log page').toBe(true);
  expect(IMPORT_RESULTS.import_targets.safeParse({ profiles: [bareTarget] }).success, 'target without login or reason').toBe(true);
  expect(sessionRefsFindInput.safeParse({}).success, 'reference search without filters').toBe(true);
});

it('requires a path-free source id in discovery and selection', () => {
  for (const sourceId of ['/fixture/src', 'folder/src', 'folder\\src']) {
    const items = [{ ...item, sourceId }];
    expect(importSourceSchema.safeParse({ ...source, sourceId }).success, 'discovered source id').toBe(false);
    expect(importPreviewInput.safeParse({ ...selection, items }).success, 'preview source id').toBe(false);
    expect(importRunInput.safeParse({ ...selection, items, mode: 'fork' }).success, 'run source id').toBe(false);
  }
});

describe.each([
  ['session_label_set', sessionLabelSetInput],
  ['session_label_remove', sessionLabelRemoveInput],
] as const)('%s', (_command, schema) => {
  it.each(['created', 'mentioned', 'review'])('accepts a pull request for %s', relation => {
    for (const ref of ['tools/Demo#3', 'https://github.com/tools/Demo/pull/3']) {
      expect(schema.safeParse({ sessionId, ref, relation }).success, relation + ' for ' + ref).toBe(true);
    }
  });

  it.each(['created', 'mentioned', 'review'])('checks the relation %s on a Jira key', relation => {
    expect(schema.safeParse({ sessionId, ref: 'AB-3', relation }).success, relation + ' for AB-3').toBe(relation !== 'review');
  });

  it.each(['x/y#', 'https://github.com/x/y/pull/'])('checks the pull request number length for %s', prefix => {
    const ref = prefix + '123456789';
    const edit = { sessionId, ref, relation: 'mentioned' };
    expect(schema.safeParse(edit).success, 'accepts a nine-digit pull request number').toBe(true);
    expect(schema.safeParse({ ...edit, ref: ref + '0' }).success, 'refuses a ten-digit pull request number').toBe(false);
  });

  it.each([' ', 'ordinary text', 'ab-1'])('refuses a mentioned reference of %j', ref => {
    expect(schema.safeParse({ sessionId, ref, relation: 'mentioned' }).success, 'mentioned label requires a reference').toBe(false);
  });

  it('refuses a Jira URL for review', () => {
    expect(schema.safeParse({ ...labelEdit, ref: 'https://example.atlassian.net/browse/AB-3' }).success, 'review requires a pull request').toBe(false);
  });
});

it('accepts a full import batch and enforces the batch and page limits', () => {
  for (const [length, expected] of [[2000, true], [2001, false]] as const) {
    const items = Array.from({ length }, (_, i) => ({ ...item, sessionId: String(i) }));
    expect(importPreviewInput.safeParse({ ...selection, items }).success, 'preview selection of ' + length).toBe(expected);
    expect(importRunInput.safeParse({ ...selection, items, mode: 'fork' }).success, 'run selection of ' + length).toBe(expected);
    const importIds = items.map(value => value.sessionId);
    expect(IMPORT_RESULTS.import_run.safeParse({ importIds }).success, 'returned jobs ' + length).toBe(expected);
    expect(importJobsChangedSchema.safeParse({ type: 'import.jobs_changed', importIds }).success, 'reported jobs ' + length).toBe(expected);
  }
  for (const [length, expected] of [[12000, true], [12001, false]] as const) {
    const warnings = Array(length).fill(samples.import_preview[1].warnings[0]);
    expect(IMPORT_RESULTS.import_preview.safeParse({ warnings }).success, 'preview warnings ' + length).toBe(expected);
  }
  for (const [length, expected] of [[200, true], [201, false]] as const) {
    expect(IMPORT_RESULTS.import_candidates.safeParse({ firstCursor, cursor: firstCursor, items: Array(length).fill(candidate) }).success, 'candidate page ' + length).toBe(expected);
    expect(IMPORT_RESULTS.import_log.safeParse({ rows: Array(length).fill(row) }).success, 'log page ' + length).toBe(expected);
  }
});
