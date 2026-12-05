import type { FakeApi } from '../fakeApi';
import { installFakeApi } from '../fakeApi';
import { createFakeExtensions, FAKE_COMMANDS, type FakeExtensions, type FakeInitial } from './fakeBackend';

export { BITWARDEN, candidate, catalogWith, pendingRow, row, status, summary, TREE_APPROVED, TREE_PENDING } from './fakeBackend';

export interface Backend extends FakeExtensions {
  readonly fake: FakeApi;
}

/** `window.api` answering the extension commands from the fake backend's tables. */
export function installBackend(initial: FakeInitial = {}): Backend {
  const extensions = createFakeExtensions(initial);
  const fake = installFakeApi(Object.fromEntries(FAKE_COMMANDS.map((command) => [command, (input: unknown) => extensions.invoke(command, input)])));
  return Object.assign(extensions, { fake });
}
