import type { Database } from '../../store/Store';
import { migrate } from '../../store/Store';
import { DEFAULT_BUILTINS, builtinDefinition } from '../builtins';
import { COORD_MODULE, coordMigrations } from '../coordMigrations';
import { resourceDefinitionInputSchema, resourceMeasureSchema, type ResourceDefinitionInput } from '../schemas';
import { storedJson } from '../storedJson';
import { BUILTIN_RESOURCES, CoordError, type BuiltinResourceId, type ResourceDefinition, type ResourceId, type ResourceMeasure, type ResourceSource } from '../types';

/** What `resource_update` may change; `null` clears an optional field. */
export interface ResourceChanges {
  readonly title?: string | undefined;
  readonly capacity?: number | undefined;
  readonly maxAmount?: number | null | undefined;
  readonly measure?: ResourceMeasure | undefined;
  readonly advice?: string | null | undefined;
  readonly defaultHoldMinutes?: number | undefined;
  readonly maxHoldMinutes?: number | undefined;
  readonly idleReleaseMinutes?: number | null | undefined;
  readonly yieldGraceMinutes?: number | null | undefined;
  readonly folderId?: string | null | undefined;
}

export type ResourceStoreEvent = { readonly type: 'changed'; readonly resourceId: ResourceId } | { readonly type: 'removed'; readonly resourceId: ResourceId };

/** The definitions the user keeps in the settings section, with the changes the definition commands make. */
export interface ResourceStore extends ResourceSource {
  get(resourceId: ResourceId): ResourceDefinition | undefined;
  define(input: ResourceDefinitionInput): ResourceDefinition;
  update(resourceId: ResourceId, changes: ResourceChanges): ResourceDefinition;
  /** Deletes the definition; a built-in is switched off. Listeners hear `removed` in the same call. */
  remove(resourceId: ResourceId): void;
  /** The named resources first, in the given order; the others keep their order after them. */
  reorder(resourceIds: readonly ResourceId[]): readonly ResourceDefinition[];
  setPaused(resourceId: ResourceId, paused: boolean): ResourceDefinition;
  /** Reads the rows again after a change outside the store (a removed folder takes its resources with it) and announces the removed ones. */
  reload(): void;
  subscribe(listener: (event: ResourceStoreEvent) => void): () => void;
}

/** Runs migration 1 of module `coord`, which holds the resource, lease log and message tables. Either service may run it first. */
export function migrateCoord(db: Database): void {
  migrate(db, COORD_MODULE, coordMigrations);
}

/**
 * The key of the `coord_meta` row that says the built-ins that are on by default were written. It is written in the transaction
 * of those rows, so an interrupted first start writes them at the next start, and a profile whose user switched every built-in
 * off does not get them back.
 */
const BUILTINS_MARKER = 'builtins';

interface Row {
  id: string;
  title: string;
  kind: 'exclusive' | 'counted';
  unit: 'MiB' | 'count' | null;
  capacity: number | null;
  max_amount: number | null;
  measure: string;
  advice: string | null;
  default_hold_minutes: number;
  max_hold_minutes: number;
  idle_release_minutes: number | null;
  yield_grace_minutes: number | null;
  folder_id: string | null;
  rank: number;
  builtin: number;
  paused: number;
}

export interface SqliteResourceStoreOptions {
  /** The folder of the built-in `disk-home`. */
  readonly homeDir: string;
  readonly now: () => Date;
  /** Whether the id names a folder of the tree; a resource's folder must be one. */
  readonly isFolder: (nodeId: string) => boolean;
}

/**
 * The resource definitions in `coord_resources` (0050 section 5.7), kept in memory between changes, since the lease service reads
 * them on every grant. Migration 1 of module `coord` must have run (`migrateCoord`). A built-in that is off has no row; defining
 * its id again turns it back on with its built-in kind and measure. A row whose measure cannot be read at the start is left out of
 * the list with a warning and stays in the table; a definition of its id takes its place. A listed resource keeps the measure in
 * memory when its row cannot be read later, since the leases on a resource end when it leaves the list.
 */
export class SqliteResourceStore implements ResourceStore {
  private cache: ResourceDefinition[] = [];
  private readonly listeners = new Set<(event: ResourceStoreEvent) => void>();
  /** The rows left out of the list, each warned about once. */
  private readonly unreadable = new Set<ResourceId>();

  constructor(
    private readonly db: Database,
    private readonly options: SqliteResourceStoreOptions,
  ) {
    this.seedBuiltins();
    this.cache = this.read();
  }

  list(): readonly ResourceDefinition[] {
    return this.cache;
  }

  get(resourceId: ResourceId): ResourceDefinition | undefined {
    return this.cache.find((definition) => definition.id === resourceId);
  }

  define(input: ResourceDefinitionInput): ResourceDefinition {
    if (this.get(input.id) !== undefined) throw new CoordError('invalid_input', `a resource ${input.id} exists; change it with resource_update`);
    const rank = this.nextRank();
    const definition = isBuiltin(input.id) ? this.builtinFrom(input.id, input, rank) : this.parsed(input, rank);
    this.checkFolder(definition.folderId);
    this.transaction(() => {
      // The new definition takes the place of a row that is left out of the list.
      if (this.unreadable.has(definition.id)) this.db.prepare('DELETE FROM coord_resources WHERE id = ?').run(definition.id);
      this.insert(definition, 'user');
    });
    this.unreadable.delete(definition.id);
    return this.changed(definition.id);
  }

  update(resourceId: ResourceId, changes: ResourceChanges): ResourceDefinition {
    const current = this.require(resourceId);
    const merged = merge(current, changes);
    const next = current.builtin ? checkBuiltin(current, merged) : { ...this.parsed(inputOf(merged), current.rank), paused: current.paused };
    this.checkFolder(next.folderId);
    this.db
      .prepare(
        `UPDATE coord_resources SET title = ?, capacity = ?, max_amount = ?, measure = ?, advice = ?, default_hold_minutes = ?, max_hold_minutes = ?,
         idle_release_minutes = ?, yield_grace_minutes = ?, folder_id = ? WHERE id = ?`,
      )
      .run(next.title, next.capacity ?? null, next.maxAmount ?? null, JSON.stringify(next.measure), next.advice ?? null, next.defaultHoldMinutes, next.maxHoldMinutes, next.idleReleaseMinutes, next.yieldGraceMinutes, next.folderId, resourceId);
    return this.changed(resourceId);
  }

  remove(resourceId: ResourceId): void {
    this.require(resourceId);
    this.db.prepare('DELETE FROM coord_resources WHERE id = ?').run(resourceId);
    this.cache = this.read();
    this.emit({ type: 'removed', resourceId });
  }

  reorder(resourceIds: readonly ResourceId[]): readonly ResourceDefinition[] {
    for (const id of resourceIds) this.require(id);
    const named = new Set(resourceIds);
    // Every row gets a new rank, also one that is left out of the list: the ranks are unique over the table.
    const stored = this.db.prepare('SELECT id FROM coord_resources ORDER BY rank').all() as { id: string }[];
    const order = [...resourceIds, ...stored.map((row) => row.id).filter((id) => !named.has(id))];
    this.transaction(() => {
      // The ranks are unique, so they move out of the way before they take their new values.
      this.db.prepare('UPDATE coord_resources SET rank = -1 - rank').run();
      const set = this.db.prepare('UPDATE coord_resources SET rank = ? WHERE id = ?');
      order.forEach((id, rank) => set.run(rank, id));
    });
    this.cache = this.read();
    for (const definition of [...this.cache]) this.emit({ type: 'changed', resourceId: definition.id });
    return this.cache;
  }

  setPaused(resourceId: ResourceId, paused: boolean): ResourceDefinition {
    this.require(resourceId);
    this.db.prepare('UPDATE coord_resources SET paused = ? WHERE id = ?').run(paused ? 1 : 0, resourceId);
    return this.changed(resourceId);
  }

  reload(): void {
    const before = this.cache.map((definition) => definition.id);
    this.cache = this.read();
    for (const id of before) if (this.get(id) === undefined) this.emit({ type: 'removed', resourceId: id });
  }

  subscribe(listener: (event: ResourceStoreEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private parsed(input: ResourceDefinitionInput, rank: number): ResourceDefinition {
    const result = resourceDefinitionInputSchema.safeParse(input);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new CoordError('invalid_input', `${issue?.path.join('.') || 'definition'}: ${issue?.message ?? 'invalid'}`);
    }
    const value = result.data;
    return {
      id: value.id,
      title: value.title,
      kind: value.kind,
      ...(value.unit === undefined ? {} : { unit: value.unit }),
      ...(value.capacity === undefined ? {} : { capacity: value.capacity }),
      ...(value.maxAmount === undefined ? {} : { maxAmount: value.maxAmount }),
      measure: value.measure,
      ...(value.advice === undefined || value.advice === '' ? {} : { advice: value.advice }),
      defaultHoldMinutes: value.defaultHoldMinutes,
      maxHoldMinutes: value.maxHoldMinutes,
      idleReleaseMinutes: value.idleReleaseMinutes,
      yieldGraceMinutes: value.yieldGraceMinutes,
      folderId: value.folderId,
      rank,
      builtin: false,
      paused: false,
    };
  }

  /**
   * A built-in keeps its title, kind, unit and measure source; the user's floor or limit (a measure of the built-in's source),
   * maximum amount, advice, holds and folder apply. Its other fields in the input are not used.
   */
  private builtinFrom(id: BuiltinResourceId, input: ResourceDefinitionInput, rank: number): ResourceDefinition {
    const base = builtinDefinition(id, this.options.homeDir, rank);
    return checkBuiltin(
      base,
      merge(base, {
        ...(input.measure?.source === base.measure.source ? { measure: input.measure } : {}),
        ...(input.maxAmount === undefined ? {} : { maxAmount: input.maxAmount }),
        ...(input.advice === undefined ? {} : { advice: input.advice }),
        ...(input.defaultHoldMinutes === undefined ? {} : { defaultHoldMinutes: input.defaultHoldMinutes }),
        ...(input.maxHoldMinutes === undefined ? {} : { maxHoldMinutes: input.maxHoldMinutes }),
        ...(input.idleReleaseMinutes === undefined ? {} : { idleReleaseMinutes: input.idleReleaseMinutes }),
        ...(input.yieldGraceMinutes === undefined ? {} : { yieldGraceMinutes: input.yieldGraceMinutes }),
        ...(input.folderId === undefined ? {} : { folderId: input.folderId }),
      }),
    );
  }

  private seedBuiltins(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM coord_meta WHERE key = ?').get(BUILTINS_MARKER) === undefined) {
        DEFAULT_BUILTINS.forEach((id, rank) => this.insert(builtinDefinition(id, this.options.homeDir, rank), 'app'));
        this.db.prepare("INSERT INTO coord_meta (key, value) VALUES (?, '1')").run(BUILTINS_MARKER);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private checkFolder(folderId: string | null): void {
    if (folderId !== null && !this.options.isFolder(folderId)) throw new CoordError('invalid_input', `folderId: no folder ${folderId}`);
  }

  private insert(definition: ResourceDefinition, createdBy: 'user' | 'app'): void {
    this.db
      .prepare(
        `INSERT INTO coord_resources (id, title, kind, unit, capacity, max_amount, measure, advice, default_hold_minutes, max_hold_minutes,
         idle_release_minutes, yield_grace_minutes, folder_id, rank, builtin, paused, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        definition.id,
        definition.title,
        definition.kind,
        definition.unit ?? null,
        definition.capacity ?? null,
        definition.maxAmount ?? null,
        JSON.stringify(definition.measure),
        definition.advice ?? null,
        definition.defaultHoldMinutes,
        definition.maxHoldMinutes,
        definition.idleReleaseMinutes,
        definition.yieldGraceMinutes,
        definition.folderId,
        definition.rank,
        definition.builtin ? 1 : 0,
        definition.paused ? 1 : 0,
        createdBy,
        this.options.now().toISOString(),
      );
  }

  private read(): ResourceDefinition[] {
    const rows = this.db.prepare('SELECT * FROM coord_resources ORDER BY rank').all() as unknown as Row[];
    return rows.flatMap((row) => {
      const measure = storedJson(resourceMeasureSchema, row.measure) ?? this.get(row.id)?.measure;
      if (measure !== undefined) return [definitionOf(row, measure)];
      if (!this.unreadable.has(row.id)) console.warn(`coord: the stored measure of the resource ${row.id} cannot be read, so the resource is left out`);
      this.unreadable.add(row.id);
      return [];
    });
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private nextRank(): number {
    const row = this.db.prepare('SELECT MAX(rank) AS top FROM coord_resources').get() as { top: number | null };
    return (row.top ?? -1) + 1;
  }

  private require(resourceId: ResourceId): ResourceDefinition {
    const definition = this.get(resourceId);
    if (definition === undefined) throw new CoordError('not_found', `no resource ${resourceId}`);
    return definition;
  }

  private changed(resourceId: ResourceId): ResourceDefinition {
    this.cache = this.read();
    this.emit({ type: 'changed', resourceId });
    return this.require(resourceId);
  }

  private emit(event: ResourceStoreEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function isBuiltin(id: ResourceId): id is BuiltinResourceId {
  return (BUILTIN_RESOURCES as readonly string[]).includes(id);
}

function definitionOf(row: Row, measure: ResourceMeasure): ResourceDefinition {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    ...(row.unit === null ? {} : { unit: row.unit }),
    ...(row.capacity === null ? {} : { capacity: row.capacity }),
    ...(row.max_amount === null ? {} : { maxAmount: row.max_amount }),
    measure,
    ...(row.advice === null ? {} : { advice: row.advice }),
    defaultHoldMinutes: row.default_hold_minutes,
    maxHoldMinutes: row.max_hold_minutes,
    idleReleaseMinutes: row.idle_release_minutes,
    yieldGraceMinutes: row.yield_grace_minutes,
    folderId: row.folder_id,
    rank: row.rank,
    builtin: row.builtin === 1,
    paused: row.paused === 1,
  };
}

function merge(current: ResourceDefinition, changes: ResourceChanges): ResourceDefinition {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (value === null && (key === 'maxAmount' || key === 'advice')) delete next[key];
    else next[key] = value;
  }
  return next as unknown as ResourceDefinition;
}

function inputOf(definition: ResourceDefinition): ResourceDefinitionInput {
  return {
    id: definition.id,
    title: definition.title,
    kind: definition.kind,
    ...(definition.unit === undefined ? {} : { unit: definition.unit }),
    ...(definition.capacity === undefined ? {} : { capacity: definition.capacity }),
    ...(definition.maxAmount === undefined ? {} : { maxAmount: definition.maxAmount }),
    measure: definition.measure,
    ...(definition.advice === undefined ? {} : { advice: definition.advice }),
    defaultHoldMinutes: definition.defaultHoldMinutes,
    maxHoldMinutes: definition.maxHoldMinutes,
    idleReleaseMinutes: definition.idleReleaseMinutes,
    yieldGraceMinutes: definition.yieldGraceMinutes,
    folderId: definition.folderId,
  };
}

/** The rules a changed built-in keeps: its title and measure source, no capacity, and a default hold not above the maximum. */
function checkBuiltin(base: ResourceDefinition, next: ResourceDefinition): ResourceDefinition {
  if (next.title !== base.title) throw new CoordError('invalid_input', `title: ${base.id} is built in and keeps its title`);
  if (next.measure.source !== base.measure.source) throw new CoordError('invalid_input', `measure: ${base.id} is built in and keeps its measure`);
  if (next.capacity !== undefined) throw new CoordError('invalid_input', `capacity: ${base.id} is measured and has no capacity`);
  if (next.defaultHoldMinutes > next.maxHoldMinutes) throw new CoordError('invalid_input', 'defaultHoldMinutes: the default hold is not above the maximum');
  return next;
}
