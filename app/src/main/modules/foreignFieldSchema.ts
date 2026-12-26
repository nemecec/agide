export type FieldClass = 'id' | 'path' | 'text' | 'value' | { readonly record: string };
export type FieldTable = Readonly<Record<string, FieldClass>>;

/** Every structural field has an entry, including containers and values of records. */
export function schemaFields(schema: unknown): Map<string, boolean> {
  const found = new Map<string, boolean>();
  const add = (path: string, free = false): void => { if (path) found.set(path, free || found.get(path) === true); };
  const walk = (value: unknown, path: string, refs: readonly string[]): void => {
    if (value === false) return;
    if (value === true) { add(path, true); return; }
    if (typeof value !== 'object' || value === null) throw new Error(`invalid schema at ${path}`);
    const node = value as Record<string, unknown>;
    add(path);
    if (typeof node['$ref'] === 'string') {
      const ref = node['$ref'];
      if (!ref.startsWith('#/')) throw new Error(`unresolved schema reference ${ref}`);
      if (refs.includes(ref)) { add(path, true); return; }
      let target: unknown = schema;
      for (const key of ref.slice(2).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))) target = (target as Record<string, unknown>)?.[key];
      walk(target, path, [...refs, ref]);
    }
    for (const [key, child] of Object.entries((node['properties'] ?? {}) as object)) walk(child, path ? `${path}.${key}` : key, refs);
    if (node['items'] !== undefined) {
      const items = node['items'];
      if (Array.isArray(items)) items.forEach((item, index) => walk(item, `${path}[${index}]`, refs));
      else walk(items, `${path}[]`, refs);
    }
    if (Array.isArray(node['prefixItems'])) node['prefixItems'].forEach((item, index) => walk(item, `${path}[${index}]`, refs));
    for (const key of ['allOf', 'anyOf', 'oneOf']) for (const child of (node[key] ?? []) as unknown[]) walk(child, path, refs);
    if (node['additionalProperties'] !== undefined && node['additionalProperties'] !== false) walk(node['additionalProperties'], `${path}{}`, refs);
    for (const child of Object.values((node['patternProperties'] ?? {}) as object)) walk(child, `${path}{}`, refs);
    if (Object.keys(node).every((key) => ['$schema', 'description', 'title', 'default'].includes(key))) add(path, true);
  };
  walk(schema, '', []);
  return found;
}

export function unclassified(schema: unknown, table: FieldTable): string[] {
  return [...schemaFields(schema)].filter(([path, free]) => {
    const kind = table[path];
    return kind === undefined || (free && (typeof kind !== 'object' || !kind.record.trim()));
  }).map(([path]) => path);
}
