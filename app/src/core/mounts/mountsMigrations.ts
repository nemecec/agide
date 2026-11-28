import type { Migration } from '../store/index';

export const MOUNTS_MODULE = 'mounts';

/**
 * The table of mounts (0044 section 4.2). It follows the `tree` module: a mount is the data behind a leaf and goes with it.
 * `agent_access` has no write value: agents hold no standing write right on a mount, each agent write is an access
 * request. Entries, the entry count and the watch tier are never stored; the count is taken again at start.
 */
export const mountsMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE mounts (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL UNIQUE REFERENCES tree_nodes(id) ON DELETE CASCADE,
        given_path TEXT NOT NULL CHECK (length(given_path) BETWEEN 1 AND 4096),
        real_path TEXT NOT NULL CHECK (substr(real_path, 1, 1) = '/'),
        kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
        root_device INTEGER NOT NULL,
        root_inode INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'read_write')),
        agent_access TEXT NOT NULL DEFAULT 'off' CHECK (agent_access IN ('off', 'read')),
        show_hidden INTEGER NOT NULL DEFAULT 0 CHECK (show_hidden IN (0, 1)),
        state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'missing', 'moved', 'refused')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX mounts_by_real_path ON mounts (real_path);
    `,
  },
];
