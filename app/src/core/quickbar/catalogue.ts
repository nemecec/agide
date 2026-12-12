import { inputJsonSchema, type JsonSchemaObject } from '../commands/jsonSchema';
import type { QuickbarEntry, QuickbarFacts } from './allowList';
import { registeredEntries } from './answer';

export interface CatalogueItem {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly input: JsonSchemaObject;
}

/**
 * The commands the model may choose from: each registered entry of the list with its registry title and description and the
 * JSON Schema of its bar input. The bar input of `layout_switch` carries the profile's layout ids; nothing else of the
 * window, the tree or the settings is part of it.
 */
export function catalogueOf(facts: QuickbarFacts, entries?: readonly QuickbarEntry[]): CatalogueItem[] {
  return registeredEntries(facts, entries).map((entry) => {
    const command = facts.command(entry.id);
    return { id: entry.id, title: command?.title ?? entry.id, description: command?.description ?? '', input: inputJsonSchema({ input: entry.barInput(facts) }) };
  });
}
