import { join } from 'node:path';
import type { CopyFs } from './fsPort';
import { readJsonObject } from './claudeJson';
import { shellCommand } from './shell';
import type { MarketplacePreview, PluginPreview } from './types';

const PLUGINS_MAX_BYTES = 4 * 1024 * 1024;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const MARKETPLACE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The argument of `claude plugin marketplace add`, or the reason there is none. Sources with credentials are never passed on. */
function marketplaceSource(entry: unknown): { readonly source: string } | { readonly note: string } {
  const source = isObject(entry) ? entry['source'] : undefined;
  if (!isObject(source)) return { note: 'The source of this marketplace is not recorded.' };
  const kind = source['source'];
  if (['github', 'git', 'url'].includes(String(kind)) && ['ref', 'path', 'headers'].some((key) => Object.hasOwn(source, key))) return { note: 'This source has a revision, path or headers that the command does not preserve. Add this marketplace by hand with those options.' };
  if (kind === 'github' && typeof source['repo'] === 'string' && GITHUB_REPO.test(source['repo'])) return { source: source['repo'] };
  if ((kind === 'git' || kind === 'url') && typeof source['url'] === 'string') {
    const text = source['url'];
    if (text.startsWith('-')) return { note: 'The source has a form that a command cannot take.' };
    if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/~-]+$/.test(text)) return { source: text };
    try {
      const url = new URL(text);
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return { note: 'The source has a form that a command cannot take.' };
      if (url.password !== '' || (url.username !== '' && url.username !== 'git')) return { note: 'The source carries credentials, so it is not shown. Add the marketplace by hand.' };
      if (url.search !== '') return { note: 'The source has a query that may carry credentials, so it is not shown. Add the marketplace by hand.' };
      return { source: text };
    } catch {
      return { note: 'The source has a form that a command cannot take.' };
    }
  }
  if ((kind === 'directory' || kind === 'file') && typeof source['path'] === 'string' && source['path'].startsWith('/')) return { source: source['path'] };
  return { note: 'The source has a form that a command cannot take.' };
}

export interface PluginLists {
  readonly marketplaces: MarketplacePreview[];
  readonly plugins: PluginPreview[];
}

/**
 * The marketplaces and user-level plugins of a Claude folder with the commands that add them to the target folder.
 * Only these two files of `plugins/` are read, and only names, sources and scopes are taken from them.
 */
export function listPlugins(fs: CopyFs, folder: string, target: string): PluginLists {
  const env = { CLAUDE_CONFIG_DIR: target };
  const marketplaces: MarketplacePreview[] = [];
  const known = readJsonObject(fs, join(folder, 'plugins', 'known_marketplaces.json'), PLUGINS_MAX_BYTES);
  if (known.kind === 'ok') {
    for (const name of Object.keys(known.value).sort()) {
      if (!MARKETPLACE_NAME.test(name)) continue;
      const found = marketplaceSource(known.value[name]);
      marketplaces.push('source' in found ? { name, source: found.source, command: shellCommand(env, ['claude', 'plugin', 'marketplace', 'add', found.source]) } : { name, note: found.note });
    }
  }
  const plugins: PluginPreview[] = [];
  const installed = readJsonObject(fs, join(folder, 'plugins', 'installed_plugins.json'), PLUGINS_MAX_BYTES);
  const table = installed.kind === 'ok' && isObject(installed.value['plugins']) ? installed.value['plugins'] : {};
  for (const id of Object.keys(table).sort()) {
    if (!PLUGIN_ID.test(id)) continue;
    const records = Array.isArray(table[id]) ? (table[id] as unknown[]) : [];
    const user = records.some((record) => isObject(record) && (record['scope'] === 'user' || record['scope'] === undefined));
    plugins.push(user ? { id, command: shellCommand(env, ['claude', 'plugin', 'install', id]) } : { id, note: 'Installed for a project, so no command is built.' });
  }
  return { marketplaces, plugins };
}
