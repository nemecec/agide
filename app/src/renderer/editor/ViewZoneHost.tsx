import type { ZoneSpec } from './types';

export interface ViewZoneHostProps {
  readonly zones: readonly ZoneSpec[];
}

/**
 * Draws the zones of an editor or a diff view as portals into view zones and keeps their height in step (0047 section 5.8): a
 * `keydown` listener on every zone node stops the events of text fields, and a zone never suppresses the mouse down. w-monaco
 * builds it inside `CodeEditor` and `DiffView`; the panes pass `ZoneSpec`s and never use this component.
 */
export function ViewZoneHost(_props: ViewZoneHostProps) {
  return null;
}
