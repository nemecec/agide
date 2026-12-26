import type { SerializedDockview } from 'dockview-react';
import type { ContextValues } from '../../core/blocks/context';
import type { ArrangementNode, LayoutDocument } from '../../core/blocks/layout';
import { arrangementsClose, fromDockview, normalizeArrangement, panelIds } from './dockviewAdapter';

/** Pane types whose group shows no tab header: window edges such as the profile rail. */
const HEADERLESS_TYPES: ReadonlySet<string> = new Set(['agide/profile-rail']);

const humanise = (segment: string): string => {
  const words = segment.replace(/[-_]+/g, ' ').trim();
  return words === '' ? segment : words.charAt(0).toUpperCase() + words.slice(1);
};

/** Pane types whose tab title is not their type id in words. */
const TITLES_BY_TYPE: ReadonlyMap<string, string> = new Map([['agide/coord', 'Resources'], ['agide/assistant', 'Assistant activity']]);

const plainTitleOf = (layout: LayoutDocument, id: string): string => {
  const instance = layout.instances[id];
  const config = instance?.config['title'];
  if (typeof config === 'string') return config;
  if (instance === undefined) return id;
  return TITLES_BY_TYPE.get(instance.type) ?? humanise(instance.type.split('/').at(-1) ?? id);
};

/**
 * The tab title: the instance's `title` config, else the title of its type where that is not the type id in words, else the last
 * segment of its type id in words ("Usage ranking"), else its id. Panes that would show the same title get a number so their tabs
 * differ.
 */
export function titleOf(layout: LayoutDocument, id: string): string {
  const title = plainTitleOf(layout, id);
  const same = Object.keys(layout.instances).filter((other) => plainTitleOf(layout, other) === title).sort();
  return same.length > 1 ? `${title} ${same.indexOf(id) + 1}` : title;
}

/** Values of a pane's inputs: a context binding reads the shared context, a value binding is fixed. Data sources have no value yet. */
export function resolveInputs(bindings: LayoutDocument['instances'][string]['bindings'], context: Partial<ContextValues>): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const [name, binding] of Object.entries(bindings ?? {})) {
    if ('context' in binding) inputs[name] = context[binding.context];
    else if ('value' in binding) inputs[name] = binding.value;
  }
  return inputs;
}

/** Widths of panes that keep one width at every window size (0035 3.3: the rail is 52 px). */
const FIXED_WIDTHS: ReadonlyMap<string, number> = new Map([['agide/profile-rail', 52]]);

/** The fixed width of a group whose panes all share one, else undefined. */
export function fixedWidth(panelTypes: readonly string[]): number | undefined {
  const widths = new Set(panelTypes.map((type) => FIXED_WIDTHS.get(type)));
  const [only] = widths;
  return widths.size === 1 ? only : undefined;
}

/** True for a group that holds only headerless panes. */
export function hidesHeader(panelTypes: readonly string[]): boolean {
  return panelTypes.length > 0 && panelTypes.every((type) => HEADERLESS_TYPES.has(type));
}

/** True when the engine already shows the layout: the same panels, close arrangement and the same titles. */
export function engineShows(shown: SerializedDockview, layout: LayoutDocument, titles: readonly { id: string; title?: string | undefined }[]): boolean {
  const wanted = Object.keys(layout.instances).sort();
  return (
    JSON.stringify(panelIds(shown)) === JSON.stringify(wanted) &&
    arrangementsClose(fromDockview(shown), normalizeArrangement(layout.arrangement)) &&
    titles.every((panel) => panel.title === titleOf(layout, panel.id))
  );
}

/**
 * What the engine does with a layout that arrives: `shows` when it shows the layout already; `ahead` when it shows the same panels
 * in another arrangement and the revision is one whose document it has taken in (the one it showed last, or one its own save
 * made), so the difference is a change of the user that is still to be saved; `rebuild` for any other layout, such as an undo,
 * an agent's change, a file edit or the change of another window.
 */
export function syncStep(shown: SerializedDockview, layout: LayoutDocument, revision: number, known: ReadonlySet<number>): 'shows' | 'ahead' | 'rebuild' {
  if (engineShows(shown, layout, [])) return 'shows';
  const samePanels = JSON.stringify(panelIds(shown)) === JSON.stringify(Object.keys(layout.instances).sort());
  return samePanels && known.has(revision) ? 'ahead' : 'rebuild';
}

/**
 * The revisions the engine knows after a step at `revision`. Once it shows that revision, it holds that document: the revisions
 * below it do not come back, since the revisions of a layout only grow, and the ones above it, which its own saves made before
 * their layout arrived, stay. An `ahead` step changes nothing.
 */
export function knownAfter(step: 'shows' | 'ahead' | 'rebuild', revision: number, known: ReadonlySet<number>): Set<number> {
  if (step === 'ahead') return new Set(known);
  return new Set([revision, ...[...known].filter((other) => other > revision)]);
}

/**
 * The arrangement to save after the user rearranged the engine, or undefined when nothing needs saving:
 * the engine shows other panels than the layout holds (it is mid-reload), or the arrangement did not change.
 */
export function arrangementToSave(shown: SerializedDockview, layout: LayoutDocument): ArrangementNode | undefined {
  const wanted = Object.keys(layout.instances).sort();
  if (JSON.stringify(panelIds(shown)) !== JSON.stringify(wanted)) return undefined;
  const arrangement = fromDockview(shown);
  return arrangementsClose(arrangement, normalizeArrangement(layout.arrangement)) ? undefined : arrangement;
}
