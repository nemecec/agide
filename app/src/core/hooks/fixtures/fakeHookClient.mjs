// Test support for the stand-ins of the claude CLI (the e2e, agents and visual-check fakes). It reads --settings as the
// CLI does, as inline JSON or as the path of a JSON file, and posts the `http` hook entries (0043 section 4.1): the
// payload as the JSON body, the entry's headers, its timeout in seconds. Posts go out in the order the events happen;
// a held request (the app holds a PermissionRequest until the user answers) does not hold back the later ones.
import { readFileSync } from 'node:fs';

/** The settings named by `--settings` in the arguments, or no hooks without the flag. */
export function readSettings(args) {
  const index = args.indexOf('--settings');
  if (index < 0) return { hooks: {} };
  const value = args[index + 1];
  return JSON.parse(value.trim().startsWith('{') ? value : readFileSync(value, 'utf8'));
}

/** A poster of `http` hook entries; `settled()` resolves once every post that is not held has its answer. */
export function createHookPoster() {
  let chain = Promise.resolve();
  return {
    post(hook, payload, { held = false } = {}) {
      const send = () =>
        fetch(hook.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...hook.headers },
          body: payload,
          signal: AbortSignal.timeout((hook.timeout ?? 30) * 1000),
        })
          .then((response) => response.text())
          .catch(() => undefined);
      if (held) void chain.then(send);
      else chain = chain.then(send);
    },
    settled: () => chain,
  };
}
