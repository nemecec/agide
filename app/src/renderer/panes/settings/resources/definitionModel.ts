import { resourceDefinitionInputSchema, type ResourceDefinitionInput } from '../../../../core/coord/schemas';
import { formatAmount } from '../../coord/coordModel';
import { BUILTIN_RESOURCES, DEFAULT_HOLD_MINUTES, DOCKER_DISK_LIMIT_MIB, IDLE_RELEASE_MINUTES, MAX_HOLD_MINUTES, YIELD_GRACE_MINUTES, type ResourceDefinition, type ResourceMeasure } from '../../../../core/coord/types';

/**
 * The form of the resource Dialog and its rules (0050 sections 5.2 and 5.11): the typed values as text, the definition the
 * contract's schema accepts, the validation messages from that schema in words for the form, and the changes an edit sends.
 */

/** Why a new resource cannot have the id of a built-in one. */
export const BUILTIN_ID_WORDS = 'This id belongs to a built-in resource; switch it on in the list';

export type MeasureChoice = 'none' | 'disk' | 'docker-disk';

export interface DefinitionForm {
  readonly id: string;
  readonly title: string;
  readonly kind: 'exclusive' | 'counted';
  readonly unit: 'MiB' | 'count';
  readonly measure: MeasureChoice;
  readonly capacity: string;
  readonly maxAmount: string;
  readonly folder: string;
  readonly floorMiB: string;
  readonly limitMiB: string;
  readonly advice: string;
  readonly defaultHoldMinutes: string;
  readonly maxHoldMinutes: string;
  /** Never released for idleness (`idleReleaseMinutes: null`). */
  readonly idleNever: boolean;
  readonly idleReleaseMinutes: string;
  /** No question before the end (`yieldGraceMinutes: null`). */
  readonly graceNone: boolean;
  readonly yieldGraceMinutes: string;
  /** '' for every session of the profile. */
  readonly folderId: string;
}

export type FormField = keyof DefinitionForm;
export type FieldErrors = Partial<Record<FormField, string>>;

export function emptyForm(): DefinitionForm {
  return {
    id: '',
    title: '',
    kind: 'exclusive',
    unit: 'count',
    measure: 'none',
    capacity: '',
    maxAmount: '',
    folder: '',
    floorMiB: '1024',
    limitMiB: String(DOCKER_DISK_LIMIT_MIB),
    advice: '',
    defaultHoldMinutes: String(DEFAULT_HOLD_MINUTES),
    maxHoldMinutes: String(MAX_HOLD_MINUTES),
    idleNever: false,
    idleReleaseMinutes: String(IDLE_RELEASE_MINUTES),
    graceNone: false,
    yieldGraceMinutes: String(YIELD_GRACE_MINUTES),
    folderId: '',
  };
}

const text = (value: number | undefined): string => (value === undefined ? '' : String(value));

/** The form of a stored definition, for an edit. */
export function formOf(definition: ResourceDefinition): DefinitionForm {
  const measure = definition.measure;
  const base = emptyForm();
  return {
    ...base,
    id: definition.id,
    title: definition.title,
    kind: definition.kind,
    unit: definition.unit ?? 'count',
    measure: measure.source === 'disk' || measure.source === 'docker-disk' ? measure.source : 'none',
    capacity: text(definition.capacity),
    maxAmount: text(definition.maxAmount),
    folder: measure.source === 'disk' ? measure.folder : '',
    floorMiB: measure.source === 'disk' ? String(measure.floorMiB) : base.floorMiB,
    limitMiB: measure.source === 'docker-disk' ? String(measure.limitMiB) : base.limitMiB,
    advice: definition.advice ?? '',
    defaultHoldMinutes: String(definition.defaultHoldMinutes),
    maxHoldMinutes: String(definition.maxHoldMinutes),
    idleNever: definition.idleReleaseMinutes === null,
    idleReleaseMinutes: definition.idleReleaseMinutes === null ? base.idleReleaseMinutes : String(definition.idleReleaseMinutes),
    graceNone: definition.yieldGraceMinutes === null,
    yieldGraceMinutes: definition.yieldGraceMinutes === null ? base.yieldGraceMinutes : String(definition.yieldGraceMinutes),
    folderId: definition.folderId ?? '',
  };
}

const capitalize = (message: string): string => (message === '' ? message : `${message[0]?.toUpperCase() ?? ''}${message.slice(1)}`);

interface Issue {
  readonly code: string;
  readonly message: string;
  readonly path: readonly PropertyKey[];
  readonly origin?: string;
  readonly minimum?: number | bigint;
  readonly maximum?: number | bigint;
  readonly expected?: string;
  readonly format?: string;
}

/** A schema issue in the words of the form. The contract's own messages (the id rule, the rules between fields) stay as written. */
export function issueMessage(issue: Issue): string {
  if (issue.code === 'too_small' && issue.origin === 'number') return `At least ${String(issue.minimum)}`;
  if (issue.code === 'too_big' && issue.origin === 'number') return `At most ${String(issue.maximum)}`;
  if (issue.code === 'too_small' && issue.origin === 'string') return 'Required';
  if (issue.code === 'too_big' && issue.origin === 'string') return `At most ${String(issue.maximum)} characters`;
  if (issue.code === 'too_big' && issue.origin === 'array') return `At most ${String(issue.maximum)} entries`;
  if (issue.code === 'invalid_type' && issue.expected === 'int') return 'A whole number';
  if (issue.code === 'invalid_format' && issue.format === 'starts_with') return 'A full path that starts with /';
  return capitalize(issue.message);
}

/** The field of the form a schema issue belongs to; the parts of the measure have fields of their own. */
function fieldOf(path: readonly PropertyKey[]): FormField {
  const [first, second] = path;
  if (first === 'measure') {
    if (second === 'folder') return 'folder';
    if (second === 'floorMiB') return 'floorMiB';
    if (second === 'limitMiB') return 'limitMiB';
    return 'measure';
  }
  if (first === 'idleReleaseMinutes' || first === 'yieldGraceMinutes' || first === 'capacity' || first === 'maxAmount' || first === 'unit' || first === 'kind') return first;
  if (first === 'id' || first === 'title' || first === 'advice' || first === 'defaultHoldMinutes' || first === 'maxHoldMinutes' || first === 'folderId') return first;
  return 'title';
}

const WHOLE = /^-?\d+$/;

/** A typed number: undefined when empty, NaN when it is not a whole number, so the form can say so before the schema runs. */
function numberOf(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  return WHOLE.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function measureOf(form: DefinitionForm): ResourceMeasure | Record<string, unknown> {
  if (form.kind === 'exclusive' || form.measure === 'none') return { source: 'none' };
  if (form.measure === 'disk') return { source: 'disk', folder: form.folder.trim(), floorMiB: numberOf(form.floorMiB) };
  return { source: 'docker-disk', limitMiB: numberOf(form.limitMiB) };
}

/**
 * The definition the form describes, checked with the contract's `resourceDefinitionInputSchema`, or the message per field. Fields
 * that do not apply to the kind are left out: an exclusive resource sends no unit, capacity, maximum or measure, and a measured one
 * no capacity. A new resource may not take the id of a built-in: `resource_define` would switch the built-in on in its place.
 */
export function definitionOf(form: DefinitionForm, purpose: 'define' | 'edit' = 'define'): { readonly input?: ResourceDefinitionInput; readonly errors: FieldErrors } {
  const errors: FieldErrors = {};
  const takesBuiltinId = purpose === 'define' && (BUILTIN_RESOURCES as readonly string[]).includes(form.id.trim());
  const numeric: [FormField, string][] = [
    ['defaultHoldMinutes', form.defaultHoldMinutes],
    ['maxHoldMinutes', form.maxHoldMinutes],
    ...(form.idleNever ? [] : ([['idleReleaseMinutes', form.idleReleaseMinutes]] as [FormField, string][])),
    ...(form.graceNone ? [] : ([['yieldGraceMinutes', form.yieldGraceMinutes]] as [FormField, string][])),
    ...(form.kind === 'counted' ? ([['maxAmount', form.maxAmount]] as [FormField, string][]) : []),
    ...(form.kind === 'counted' && form.measure === 'none' ? ([['capacity', form.capacity]] as [FormField, string][]) : []),
    ...(form.kind === 'counted' && form.measure === 'disk' ? ([['floorMiB', form.floorMiB]] as [FormField, string][]) : []),
    ...(form.kind === 'counted' && form.measure === 'docker-disk' ? ([['limitMiB', form.limitMiB]] as [FormField, string][]) : []),
  ];
  for (const [field, value] of numeric) if (Number.isNaN(numberOf(value))) errors[field] = 'A whole number';
  const counted = form.kind === 'counted';
  const raw: Record<string, unknown> = {
    id: form.id.trim(),
    title: form.title,
    kind: form.kind,
    ...(counted ? { unit: form.measure === 'none' ? form.unit : 'MiB' } : {}),
    ...(counted && form.measure === 'none' ? { capacity: numberOf(form.capacity) } : {}),
    ...(counted && numberOf(form.maxAmount) !== undefined ? { maxAmount: numberOf(form.maxAmount) } : {}),
    measure: measureOf(form),
    ...(form.advice.trim() === '' ? {} : { advice: form.advice.trim() }),
    defaultHoldMinutes: numberOf(form.defaultHoldMinutes),
    maxHoldMinutes: numberOf(form.maxHoldMinutes),
    idleReleaseMinutes: form.idleNever ? null : numberOf(form.idleReleaseMinutes),
    yieldGraceMinutes: form.graceNone ? null : numberOf(form.yieldGraceMinutes),
    folderId: form.folderId === '' ? null : form.folderId,
  };
  if (takesBuiltinId) errors.id = BUILTIN_ID_WORDS;
  if (Object.keys(errors).length > 0) return { errors };
  const parsed = resourceDefinitionInputSchema.safeParse(raw);
  if (parsed.success) return { input: raw as ResourceDefinitionInput, errors };
  for (const issue of parsed.error.issues) {
    const field = fieldOf(issue.path);
    errors[field] ??= issueMessage(issue as unknown as Issue);
  }
  return { errors };
}

/** The keys `resource_update` takes; the id, the kind and the unit stay as they are. */
const CHANGEABLE = ['title', 'capacity', 'maxAmount', 'measure', 'advice', 'defaultHoldMinutes', 'maxHoldMinutes', 'idleReleaseMinutes', 'yieldGraceMinutes', 'folderId'] as const;

/** What an edit changes, for `resource_update`: only the fields that differ; a maximum amount or an advice that is gone is `null`. */
export function changesOf(before: ResourceDefinition, input: ResourceDefinitionInput): Record<string, unknown> {
  const after = input as Record<string, unknown>;
  const was = before as unknown as Record<string, unknown>;
  const changes: Record<string, unknown> = {};
  for (const key of CHANGEABLE) {
    const next = after[key];
    const previous = was[key];
    if (next === undefined) {
      if ((key === 'maxAmount' || key === 'advice') && previous !== undefined) changes[key] = null;
      continue;
    }
    if (JSON.stringify(next) !== JSON.stringify(previous ?? null)) changes[key] = next;
  }
  return changes;
}

/** One line that says what a definition is, for the settings table. Built from the user's own definition; the folder path is shown as typed. */
export function definitionSummary(definition: ResourceDefinition, folderTitle: (folderId: string) => string | undefined): string {
  const amount = (value: number): string => formatAmount(value, definition.unit);
  const measure = definition.measure;
  const what =
    definition.kind === 'exclusive'
      ? 'One holder at a time'
      : measure.source === 'disk'
        ? `Free disk of ${measure.folder}, floor ${amount(measure.floorMiB)}`
        : measure.source === 'docker-disk'
          ? `Docker's disk use, limit ${amount(measure.limitMiB)}`
          : measure.source === 'app-started'
            ? 'Agents that Agide starts, read only'
            : `Capacity ${amount(definition.capacity ?? 0)}`;
  const most = definition.maxAmount === undefined ? '' : `, at most ${amount(definition.maxAmount)} per lease`;
  const scope = definition.folderId === null ? '' : `, sessions in ${folderTitle(definition.folderId) ?? 'a folder that is gone'}`;
  return `${what}${most}${scope}`;
}

/** Whether the user may edit a definition: every one but the read-only count of app-started agents. */
export const editable = (definition: ResourceDefinition): boolean => definition.measure.source !== 'app-started';

/** The ids in the new order after moving one up or down by one place; unchanged at either end. */
export function moved(ids: readonly string[], id: string, by: -1 | 1): string[] {
  const index = ids.indexOf(id);
  const target = index + by;
  if (index < 0 || target < 0 || target >= ids.length) return [...ids];
  const next = [...ids];
  [next[index], next[target]] = [next[target] as string, next[index] as string];
  return next;
}
