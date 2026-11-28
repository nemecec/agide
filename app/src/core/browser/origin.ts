/** True for `scheme://host[:port]` with nothing after it: the only URL form the access log and the digest keep. */
export function isBareOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.origin !== 'null' && url.origin === value;
}

/**
 * The fixed origins of app surfaces in the access log (0044 section 4.13): a note or a mounted file has no web origin, and
 * `new URL('agide://notes').origin` is `'null'`, so the log keeps these two values.
 */
export const APP_SURFACE_ORIGINS: readonly string[] = ['app:notes', 'app:mounts'];

/** What the access log accepts as the origin of an entry: a web origin or the fixed origin of an app surface. */
export function isLogOrigin(value: string): boolean {
  return isBareOrigin(value) || APP_SURFACE_ORIGINS.includes(value);
}
