// The default profile of an app root that a script starts the app on. A fresh root gets an isolated default profile with
// an empty Claude folder, so a script that relies on `CLAUDE_CONFIG_DIR` or on the environment of the app writes the
// profile first: it shares the CLI login and the tool credentials of the environment, as the default profile of a root
// with older data does. The content is the one of `defaultSettings({ isDefaultProfile: true, claudeConfigDir: '' })`;
// a vitest file parses it with the real schemas.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_PROFILE_SETTINGS = {
  schema: 1,
  claudeConfig: { mode: 'cli-default' },
  tools: { mode: 'inherit' },
  isolation: { provider: 'local' },
  showBadge: true,
  shareUnread: true,
};

export const defaultProfileDefinition = () => ({ schema: 1, id: 'default', name: 'Default', colour: '#5b7fa6', createdAt: new Date().toISOString() });

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function privateFile(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Writes `profiles/default/` under `root` unless it exists. Answers whether it wrote. */
export function seedDefaultProfile(root) {
  const dir = join(root, 'profiles', 'default');
  if (existsSync(dir)) return false;
  privateDirectory(root);
  privateDirectory(join(root, 'profiles'));
  privateDirectory(dir);
  privateDirectory(join(dir, 'data'));
  privateFile(join(dir, 'settings.json'), DEFAULT_PROFILE_SETTINGS);
  privateFile(join(dir, 'profile.json'), defaultProfileDefinition());
  return true;
}
