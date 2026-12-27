import type { Database } from '../../core/store/index';

export interface StateTable { readonly name: string; readonly primary: readonly string[]; readonly rows: readonly Record<string, unknown>[]; readonly foreign?: readonly { from: string; table: string; to: string }[] }

function strings(value: unknown): string[] {
  if (typeof value === 'string') {
    try { return [value, ...strings(JSON.parse(value))]; } catch { return [value]; }
  }
  if (Array.isArray(value)) return value.flatMap(strings);
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}

/** The records of the assistant, whose rows name things of every folder. A row is part of a folder only when it is one of its seeds. */
const ASSISTANT_RECORDS: readonly string[] = ['reader_runs', 'proposals'];

/** Follow references to the folder's objects, including references inside stored JSON, across every table. */
export function relatedRows(tables: readonly StateTable[], seeds: readonly string[]): string[] {
  const ids = new Set(seeds);
  const rows = tables.flatMap((table) => table.rows.map((row) => ({ table, row, values: strings(row) })));
  const selected = new Set<(typeof rows)[number]>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of rows) {
      if (selected.has(entry)) continue;
      const linked = entry.table.foreign?.some((key) => [...selected].some((other) => other.table.name === key.table && entry.row[key.from] !== null && entry.row[key.from] === other.row[key.to]));
      if (ASSISTANT_RECORDS.includes(entry.table.name) && !seeds.includes(String(entry.row['id']))) continue;
      if (entry.table.name === 'observation_log' ? !seeds.includes(String(entry.row['folder_id'])) : !linked && !entry.values.some((value) => ids.has(value))) continue;
      selected.add(entry);
      for (const key of entry.table.primary.length === 1 ? entry.table.primary : []) {
        const value = entry.row[key];
        if (typeof value === 'string') ids.add(value);
      }
      changed = true;
    }
  }
  return [...selected].map(({ table, row }) => `${table.name} ${JSON.stringify(row)}`).sort();
}

/** FTS document rows use the note rowid instead of a declared foreign key. Shared index pages have no folder owner. */
export function databaseRows(db: Database, seeds: readonly string[]): string[] {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
  return relatedRows(names.map(({ name }) => {
    const table = quote(name);
    const documentKey = name === 'notes_fts' ? 'rowid' : ['notes_fts_content', 'notes_fts_docsize'].includes(name) ? 'id' : undefined;
    return {
      name,
      primary: (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).filter((column) => column.pk > 0).map((column) => column.name),
      foreign: db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { from: string; table: string; to: string }[],
      rows: db.prepare(documentKey === undefined ? `SELECT * FROM ${table}` : `SELECT f.*, n.id AS owner_note_id FROM ${table} f JOIN notes n ON n.rowid = f.${documentKey}`).all() as Record<string, unknown>[],
    };
  }), seeds);
}
