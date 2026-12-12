/** What the JSON envelope of a print run says: the result text, a stop at the budget, an error, or output that is not JSON. */
export type CliResult =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'budget' }
  | { readonly kind: 'error' }
  | { readonly kind: 'unreadable' };

/** Reads the envelope the CLI writes with `--output-format json`. Only `subtype`, `is_error` and `result` are read. */
export function cliResultOf(stdout: string): CliResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: 'unreadable' };
  }
  const object = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  if (object['subtype'] === 'error_max_budget_usd') return { kind: 'budget' };
  if (object['is_error'] === true || typeof object['result'] !== 'string') return { kind: 'error' };
  return { kind: 'text', text: object['result'] };
}
