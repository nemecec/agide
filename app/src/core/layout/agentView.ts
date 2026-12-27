import { isDeepStrictEqual } from 'node:util';
import { nestingIssues, type Binding, type LayoutDocument, type LayoutIssue, type PaneInstance } from '../blocks/layout';
import type { LayoutDiff } from './diff';

/** Stands in a layout that an agent reads for a value it may not see. In a change that the agent sends, it means the stored value. */
export const WITHHELD = '(withheld)';

/** What a caller sees of a layout. */
export type LayoutLens = (layout: LayoutDocument) => LayoutDocument;

const isSetting = (value: unknown): boolean => value === null || typeof value === 'number' || typeof value === 'boolean';

type InScope = (nodeId: string) => boolean;

/** A text or an object in a config can be the title of a folder, the path of a file or an id, so an agent reads only the ids of its own nodes. */
function shownConfig(config: PaneInstance['config'], inScope: InScope): PaneInstance['config'] {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => {
      const open = isSetting(value) || (typeof value === 'string' && inScope(value));
      return [key, open ? value : WITHHELD];
    }),
  );
}

function shownBinding(binding: Binding, inScope: InScope): Binding {
  if ('context' in binding) return binding;
  if ('source' in binding) return binding.params === undefined ? binding : { value: WITHHELD };
  return isSetting(binding.value) || (typeof binding.value === 'string' && inScope(binding.value)) ? binding : { value: WITHHELD };
}

/** The layout as an agent of a folder reads it: the panes and their arrangement, without the values that can tell about another folder. */
export function layoutShownTo(inScope: InScope): LayoutLens {
  return (layout) => {
    const { floating: _floating, engineState: _engineState, ...rest } = structuredClone(layout);
    const instances = Object.entries(rest.instances).map(([id, instance]): [string, PaneInstance] => [
      id,
      {
        ...instance,
        config: shownConfig(instance.config, inScope),
        ...(instance.bindings === undefined ? {} : { bindings: Object.fromEntries(Object.entries(instance.bindings).map(([name, binding]) => [name, shownBinding(binding, inScope)])) }),
        ...(instance.scope === undefined || instance.scope === 'all' || inScope(instance.scope) ? {} : { scope: WITHHELD }),
      },
    ]);
    return { ...rest, instances: Object.fromEntries(instances) };
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isWithheld = (value: unknown): boolean => value === WITHHELD || isDeepStrictEqual(value, { value: WITHHELD });

/**
 * Puts the stored values back into a layout that a caller built from what it saw. A withheld value stands only for the
 * stored value of the same instance, pane type and key; anywhere else it is an issue, so the stored value cannot be copied,
 * lost or brought into a pane type that a capture shows.
 */
export function restoreWithheld(candidate: unknown, stored: LayoutDocument, seen: LayoutDocument): { readonly value: unknown; readonly issues: readonly LayoutIssue[] } {
  const nested = nestingIssues(candidate);
  if (nested.length > 0) return { value: candidate, issues: nested };
  const value = structuredClone(candidate);
  const issues: LayoutIssue[] = [];
  if (!isRecord(value) || !isRecord(value['instances'])) return { value, issues };
  const restore = (holder: unknown, from: unknown, shown: unknown, path: string): void => {
    if (!isRecord(holder)) return;
    for (const key of Object.keys(holder).filter((name) => isWithheld(holder[name]))) {
      if (isRecord(from) && isRecord(shown) && Object.hasOwn(shown, key) && isWithheld(shown[key])) holder[key] = structuredClone(from[key]);
      else issues.push({ path: `${path}/${key}`, message: `"${WITHHELD}" stands for a value you cannot see; leave it where layout_get shows it, in a pane of the same type, or write your own value` });
    }
  };
  for (const [id, instance] of Object.entries(value['instances'])) {
    if (!isRecord(instance)) continue;
    const known = Object.hasOwn(stored.instances, id) && stored.instances[id]?.type === instance['type'];
    const [from, shown] = known ? [stored.instances[id], seen.instances[id]] : [undefined, undefined];
    restore(instance, from, shown, `/instances/${id}`);
    restore(instance['config'], from?.config, shown?.config, `/instances/${id}/config`);
    restore(instance['bindings'], from?.bindings, shown?.bindings, `/instances/${id}/bindings`);
  }
  for (const key of ['floating', 'engineState'] as const) {
    if (Object.hasOwn(value, key)) issues.push({ path: `/${key}`, message: 'this field belongs to the user' });
    if (stored[key] !== undefined) value[key] = structuredClone(stored[key]);
    else delete value[key];
  }
  return { value, issues };
}

/** The diff with each changed value as the caller sees it. */
export function shownDiff(diff: LayoutDiff, before: LayoutDocument, after: LayoutDocument): LayoutDiff {
  return {
    ...diff,
    changed: diff.changed.map((change) => ({
      ...change,
      from: before.instances[change.instanceId]?.[change.field] ?? null,
      to: after.instances[change.instanceId]?.[change.field] ?? null,
    })),
  };
}

/** A write over a hidden value counts as a change even when it equals the stored value. */
export function writtenDiff(diff: LayoutDiff, seen: LayoutDocument, candidate: unknown): LayoutDiff {
  if (!isRecord(candidate) || !isRecord(candidate['instances'])) return diff;
  const changed = [...diff.changed];
  for (const [id, instance] of Object.entries(candidate['instances'])) {
    if (!isRecord(instance)) continue;
    const shown = seen.instances[id];
    if (!shown) continue;
    for (const field of ['config', 'bindings', 'scope'] as const) {
      const before = shown[field];
      const after = instance[field];
      const written = isWithheld(before) ? after !== undefined && !isWithheld(after)
        : isRecord(before) && isRecord(after) && Object.keys(before).some((key) => isWithheld(before[key]) && Object.hasOwn(after, key) && !isWithheld(after[key]));
      if (written && !changed.some((change) => change.instanceId === id && change.field === field)) changed.push({ instanceId: id, field, from: before ?? null, to: after ?? null });
    }
  }
  return { ...diff, changed };
}
