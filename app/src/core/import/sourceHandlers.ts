import type { ImportCommandHandlers } from './commands';

/** The handlers of the places, sources, candidates and preview commands, made by `createSourceHandlers` in `core/import/sources`. */
export type SourceHandlers = Pick<
  ImportCommandHandlers,
  'import_places_get' | 'import_place_add' | 'import_place_set' | 'import_place_remove' | 'import_sources' | 'import_candidates' | 'import_preview'
>;
