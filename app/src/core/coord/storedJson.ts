import type { z } from 'zod';

/**
 * The value of a JSON column of the module's tables. The tables check only that the text is JSON, so a row that a newer version of
 * the app wrote can hold a shape this one does not know: `undefined`, and the reader goes on with the other rows.
 */
export function storedJson<S extends z.ZodType>(schema: S, text: string): z.output<S> | undefined {
  try {
    const result = schema.safeParse(JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
