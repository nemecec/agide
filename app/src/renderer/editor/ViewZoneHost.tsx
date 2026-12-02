import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { ZoneSpec } from './types';

/** The part of a view zone that the host sets and Monaco reads again when `layoutZone` is called. */
export interface ZoneDefinition {
  afterLineNumber: number;
  heightInPx: number;
  readonly domNode: HTMLElement;
}

export interface ZoneAccessor {
  addZone(zone: ZoneDefinition): string;
  removeZone(id: string): void;
  layoutZone(id: string): void;
}

/** What an editor offers the host: the one entry point for changes to its view zones. */
export interface ZoneTarget {
  changeViewZones(callback: (accessor: ZoneAccessor) => void): void;
}

export interface ZoneTargets {
  /** The editor of a plain editor view, or the modified side of a diff view. */
  readonly modified: ZoneTarget;
  readonly original?: ZoneTarget | undefined;
  /** Changes when the editors drop their zones, for example because a model was swapped; every zone is then added again. */
  readonly generation?: number;
}

export interface ViewZoneHostProps {
  readonly zones: readonly ZoneSpec[];
  readonly targets: ZoneTargets | undefined;
}

const DEFAULT_HEIGHT = 24;

/** True for the elements a user types into: a key typed there belongs to the field, not to the editor around it. */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable === true;
}

/**
 * A zone lives inside the editor's DOM, so the editor's key bindings see the keys typed in it unless the event is stopped
 * (0047 section 5.8). React dispatches from the portal container, which sits below the zone node and the editor, so this stop
 * is the one that counts: it ends the synthetic event for the panes above the editor and the native event for Monaco.
 */
export function stopTextEntryKeys(event: ReactKeyboardEvent): void {
  if (isTextEntry(event.target)) event.stopPropagation();
}

interface Entry {
  readonly key: string;
  readonly node: HTMLElement;
  readonly content: HTMLElement;
  readonly definition: ZoneDefinition;
  target?: ZoneTarget | undefined;
  generation?: number | undefined;
  zoneId?: string | undefined;
  observer?: ResizeObserver | undefined;
}

const keyOf = (spec: ZoneSpec): string => `${spec.side ?? 'modified'}:${spec.id}`;

function createEntry(spec: ZoneSpec): Entry {
  const node = document.createElement('div');
  node.className = 'agide-zone';
  const content = document.createElement('div');
  content.className = 'agide-zone-content';
  node.append(content);
  return { key: keyOf(spec), node, content, definition: { afterLineNumber: spec.afterLine, heightInPx: spec.heightHint ?? DEFAULT_HEIGHT, domNode: node } };
}

function detach(entry: Entry): void {
  entry.observer?.disconnect();
  entry.observer = undefined;
  const { target, zoneId } = entry;
  if (target !== undefined && zoneId !== undefined) target.changeViewZones((accessor) => accessor.removeZone(zoneId));
  entry.target = undefined;
  entry.zoneId = undefined;
}

function attach(entry: Entry, target: ZoneTarget): void {
  target.changeViewZones((accessor) => {
    entry.zoneId = accessor.addZone(entry.definition);
  });
  entry.target = target;
  if (typeof ResizeObserver === 'undefined') return;
  entry.observer = new ResizeObserver(() => {
    const height = entry.content.offsetHeight;
    const { zoneId } = entry;
    if (zoneId === undefined || height === entry.definition.heightInPx) return;
    entry.definition.heightInPx = height;
    target.changeViewZones((accessor) => accessor.layoutZone(zoneId));
  });
  entry.observer.observe(entry.content);
}

/**
 * Draws the zones of an editor or a diff view as portals into view zones and keeps their height in step with their content
 * (0047 section 5.8): a React `onKeyDown` around the children stops the events of text fields, and a zone never suppresses
 * the mouse down, so a text area in a zone takes the focus. The panes pass `ZoneSpec`s to `CodeEditor` and `DiffView` and never use this component.
 */
export function ViewZoneHost({ zones, targets }: ViewZoneHostProps): ReactElement {
  const entries = useRef(new Map<string, Entry>());

  for (const spec of zones) if (!entries.current.has(keyOf(spec))) entries.current.set(keyOf(spec), createEntry(spec));

  useEffect(() => {
    const live = new Set(zones.map(keyOf));
    for (const [key, entry] of entries.current) {
      if (live.has(key)) continue;
      detach(entry);
      entries.current.delete(key);
    }
    if (targets === undefined) {
      // The editor has no model for the moment, or is gone: Monaco dropped its zones, so each one is added again with the next targets.
      for (const entry of entries.current.values()) detach(entry);
      return;
    }
    for (const spec of zones) {
      const entry = entries.current.get(keyOf(spec));
      if (entry === undefined) continue;
      const target = spec.side === 'original' && targets.original !== undefined ? targets.original : targets.modified;
      if (entry.target !== target || entry.generation !== targets.generation) {
        detach(entry);
        entry.generation = targets.generation;
        entry.definition.afterLineNumber = spec.afterLine;
        attach(entry, target);
      } else if (entry.definition.afterLineNumber !== spec.afterLine) {
        entry.definition.afterLineNumber = spec.afterLine;
        const { zoneId } = entry;
        if (zoneId !== undefined) target.changeViewZones((accessor) => accessor.layoutZone(zoneId));
      }
    }
  }, [zones, targets]);

  useEffect(
    () => () => {
      for (const entry of entries.current.values()) detach(entry);
    },
    [],
  );

  return (
    <>
      {zones.map((spec) =>
        createPortal(
          <div className="agide-zone-keys" onKeyDown={stopTextEntryKeys}>
            {spec.children}
          </div>,
          (entries.current.get(keyOf(spec)) as Entry).content,
          keyOf(spec),
        ),
      )}
    </>
  );
}
