import { z } from 'zod';
import { normalizeCandidateCursor } from './candidateCursor';
import { profileDefinitionSchema, profileIdSchema } from '../profile/schemas';
import { IMPORT_BATCH_MAX, IMPORT_ID_PATTERN, IMPORT_TOOLTIP_MAX, PAGE, REFS_PER_SESSION } from './types';

const text = z.string().max(4096);
const id = z.string().min(1).max(128);
const sourceId = id.regex(/^[A-Za-z0-9_-]+$/);
const importId = z.string().regex(IMPORT_ID_PATTERN);
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const mode = z.enum(['fork', 'in-place']);
const state = z.enum(['pending', 'running', 'imported', 'failed', 'cancelled']);
const error = z.enum(['not_found', 'folder_gone', 'folder_depth_limit', 'folder_in_app_data', 'folder_refused', 'already_in_target', 'source_changed', 'too_large', 'link_refused', 'unavailable_target', 'invalid_id', 'copy_failed']);
const relation = z.enum(['created', 'mentioned', 'review']);
const count = z.number().int().nonnegative();
export const unpagedListMax = 20_000;
const empty = z.strictObject({});
const cursor = text.optional();
const next = text.optional();
const candidateCursor = text.refine(value => normalizeCandidateCursor(value) !== undefined);

export const importPlaceSchema = z.strictObject({
  placeId: id,
  path: text,
  kind: z.enum(['folder', 'parent']),
  origin: z.enum(['default', 'profile', 'user']),
  enabled: z.boolean(),
  removed: z.literal(true).optional(),
});
const listedPlace = importPlaceSchema.omit({ removed: true });
const account = z.strictObject({ email: text, organization: text.optional() });
export const importSourceSchema = z.strictObject({
  sourceId,
  kind: z.enum(['claude', 'desktop']),
  folderName: text,
  account: account.extend({ accountUuid: z.string().uuid() }).optional(),
  accountNote: z.literal('link').optional(),
  sessionCount: count,
  incomplete: z.literal(true).optional(),
  profileId: profileIdSchema.optional(),
});
const history = z.strictObject({ at: text, targetProfileId: profileIdSchema, state });
export const importCandidateSchema = z.strictObject({
  sessionId: z.string().uuid(),
  sourceId,
  title: text,
  titleFrom: z.enum(['desktop', 'custom', 'ai', 'summary', 'prompt']),
  cwd: text,
  cwdExists: z.boolean(),
  gitBranch: text.optional(),
  entrypoint: z.enum(['cli', 'desktop', 'sdk', 'unknown']),
  lastActiveAt: text,
  sizeBytes: count,
  account: account.optional(),
  accountFrom: z.enum(['desktop', 'folder']),
  otherSourceIds: z.array(sourceId).max(IMPORT_TOOLTIP_MAX).optional(),
  priorCliSessionIds: z.array(z.string().uuid()).max(IMPORT_TOOLTIP_MAX).optional(),
  archived: z.boolean().optional(),
  maybeRunning: z.boolean(),
  imports: z.array(history).max(unpagedListMax),
}).refine(value => value.titleFrom !== 'prompt' || [...value.title].length <= 120, { path: ['title'], message: 'A prompt title is at most 120 characters.' });

export const importRowSchema = z.strictObject({
  sourceSessionId: sessionId,
  sourceFolder: text,
  sourceEmail: text.optional(),
  sourceOrg: text.optional(),
  sourceCwd: text,
  sourceTitle: text,
  targetProfile: profileIdSchema,
  newSessionId: sessionId,
  mode,
  targetFolderId: id.optional(),
  folderTitle: text.optional(),
  importId,
  state,
  requestedAt: text,
  finishedAt: text.optional(),
  resultSessionId: sessionId.optional(),
  resultLeafId: id.optional(),
  error: error.optional(),
});

const jobStatus = importRowSchema.pick({
  importId: true, targetProfile: true, state: true, error: true,
  newSessionId: true, requestedAt: true, finishedAt: true,
});

export const importPreviewItemSchema = z.strictObject({ sourceId, sessionId });
const selection = { items: z.array(importPreviewItemSchema).min(1).max(IMPORT_BATCH_MAX), targetProfileId: profileIdSchema };
const warningKind = z.enum(['account_differs', 'folder_gone', 'may_be_running', 'already_in_target', 'from_agent_folder', 'wide_cwd']);
const warning = z.strictObject({ sessionId, kind: warningKind, detail: text });
const profile = profileDefinitionSchema.pick({ id: true, name: true, colour: true })
  .extend({ loginEmail: text.optional(), own: z.boolean(), unavailable: text.optional() });

const jiraKey = /^[A-Z][A-Z0-9_]{1,9}-[0-9]{1,7}$/;
const pullRequestRef = /^(?:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#|https:\/\/github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}\/pull\/)[0-9]{1,9}$/;
const labelFields = {
  addedBy: z.enum(['user', 'pr_link', 'agent', 'scan']),
  inUserMessage: z.boolean(),
  suppressed: z.boolean(),
  firstSeenAt: text,
};
export const labelSchema = z.discriminatedUnion('refKind', [
  z.strictObject({ ...labelFields, refKind: z.literal('pr'), refKey: z.string().regex(/^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}#[0-9]{1,9}$/), relation }),
  z.strictObject({ ...labelFields, refKind: z.literal('jira'), refKey: z.string().regex(jiraKey), relation: z.enum(['created', 'mentioned']) }),
]);
const labels = z.strictObject({ labels: z.array(labelSchema).max(2 * REFS_PER_SESSION) });
const ref = text.min(1);
const labelRef = ref.refine(value => jiraKey.test(value) || pullRequestRef.test(value), 'Enter a Jira key or a pull request.');
const labelEdit = z.strictObject({ sessionId, ref: labelRef, relation }).refine(edit => edit.relation !== 'review' || pullRequestRef.test(edit.ref), {
  path: ['ref'], message: 'A review label requires a pull request.',
});
const importIds = z.array(importId).max(PAGE);
const changedImportIds = z.array(importId).max(IMPORT_BATCH_MAX).readonly();

export const importPlacesGetInput = empty;
export const importPlaceAddInput = empty;
export const importPlaceSetInput = z.strictObject({ placeId: id, enabled: z.boolean() });
export const importPlaceRemoveInput = z.strictObject({ placeId: id });
export const importSourcesInput = empty;
export const importCandidatesInput = z.strictObject({
  sourceIds: z.array(sourceId).max(unpagedListMax), query: text.optional(), hideImported: z.boolean(), hideArchived: z.boolean(), cursor: candidateCursor.optional(),
});
export const importTargetsInput = empty;
export const importPreviewInput = z.strictObject(selection);
export const importRunInput = z.strictObject({ ...selection, mode, folderId: id.optional(), newFolderTitle: text.optional() });
export const importStopInput = z.strictObject({ importId });
export const importLogInput = z.strictObject({ cursor, importIds: z.array(importId).max(IMPORT_BATCH_MAX).optional() });
export const importLogRemoveInput = z.strictObject({ importIds });
export const sessionRefsFindInput = z.strictObject({ text: text.optional(), ref: ref.optional(), relation: relation.optional() });
export const sessionLabelsGetInput = z.strictObject({ sessionId });
export const sessionLabelsOpenInput = z.strictObject({ nodeId: id });
export const sessionLabelSetInput = labelEdit;
export const sessionLabelRemoveInput = labelEdit;
export const sessionLabelAddInput = z.strictObject({ ref, relation: z.literal('review') });

export const importHistoryPage = z.strictObject({ rows: z.array(importRowSchema).max(PAGE), next });

export const IMPORT_RESULTS = {
  import_places_get: z.strictObject({ places: z.array(listedPlace).max(unpagedListMax) }),
  import_place_add: z.union([z.strictObject({ place: listedPlace }), z.strictObject({ cancelled: z.literal(true) })]),
  import_place_set: z.strictObject({ place: listedPlace }),
  import_place_remove: z.strictObject({ removed: z.boolean() }),
  import_sources: z.strictObject({ sources: z.array(importSourceSchema).max(unpagedListMax) }),
  import_candidates: z.strictObject({ items: z.array(importCandidateSchema).max(PAGE), firstCursor: candidateCursor, cursor: candidateCursor, next: candidateCursor.optional() }),
  import_targets: z.strictObject({ profiles: z.array(profile).max(unpagedListMax) }),
  import_preview: z.strictObject({ warnings: z.array(warning).max(IMPORT_BATCH_MAX * warningKind.options.length) }),
  import_run: z.strictObject({ importIds: z.array(importId).max(IMPORT_BATCH_MAX) }),
  import_stop: z.strictObject({ stopped: z.boolean() }),
  import_log: z.union([
    importHistoryPage,
    z.strictObject({ rows: z.array(jobStatus).max(IMPORT_BATCH_MAX) }),
  ]),
  import_log_remove: z.strictObject({ removed: count }),
  session_refs_find: z.strictObject({ leafIds: z.array(id).max(unpagedListMax) }),
  session_labels_get: labels,
  session_labels_open: z.strictObject({ opened: z.literal(true) }),
  session_label_set: labels,
  session_label_remove: labels,
  session_label_add: z.union([
    labels.extend({ applied: z.literal(true) }),
    z.strictObject({ applied: z.literal(false), access: z.literal('pending'), requestId: id }),
    z.strictObject({ applied: z.literal(false), reason: z.enum(['not_a_reference', 'cap_reached', 'removed_by_user']) }),
  ]),
} as const;

export const importJobsChangedSchema = z.strictObject({ type: z.literal('import.jobs_changed'), importIds: changedImportIds });
export const sessionRefsChangedSchema = z.strictObject({ type: z.literal('sessionrefs.changed'), sessionId });
