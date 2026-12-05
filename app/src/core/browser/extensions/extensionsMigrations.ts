import type { Migration } from '../../store/Store';

export const EXTENSIONS_MODULE = 'browser_extensions';

/**
 * Module `browser_extensions`, migration 1: the versions that were imported or downloaded, with their
 * state, and the hosts that extensions tried to reach and were blocked from. The blocked-host table holds hosts only: no
 * path, query, port, method or body.
 */
export const extensionsMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE browser_extension_versions (
  extension_id    TEXT NOT NULL CHECK (length(extension_id) = 32 AND extension_id NOT GLOB '*[^a-p]*'),
  version         TEXT NOT NULL CHECK (version GLOB '[0-9]*' AND length(version) <= 32),
  name            TEXT NOT NULL CHECK (length(name) <= 80),
  dir             TEXT NOT NULL,                -- relative to the profile data directory
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('chrome_profile', 'web_store', 'directory')),
  source_profile  TEXT,                         -- the Chrome profile folder name, such as "Profile 1"
  source_written_at TEXT,                       -- when Chrome wrote the version folder; for a download, when it was downloaded
  package_sha256  TEXT CHECK (package_sha256 IS NULL OR length(package_sha256) = 64),  -- the downloaded CRX file
  tree_hash       TEXT NOT NULL CHECK (length(tree_hash) = 64),
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  permissions_json TEXT NOT NULL,               -- PermissionSummary
  verification    TEXT NOT NULL CHECK (verification IN ('webstore_signature', 'tree_hashes', 'none')),
  state           TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'previous', 'refused', 'changed')),
  refusal         TEXT,
  bytes           INTEGER NOT NULL CHECK (bytes >= 0),
  imported_at     TEXT NOT NULL,
  approved_at     TEXT,
  PRIMARY KEY (extension_id, version, tree_hash),
  CHECK ((state = 'refused') = (refusal IS NOT NULL)),
  CHECK (state NOT IN ('approved', 'previous') OR approved_at IS NOT NULL),
  CHECK (source_kind <> 'chrome_profile' OR source_profile IS NOT NULL),
  CHECK ((source_kind = 'web_store') = (package_sha256 IS NOT NULL)),
  CHECK (source_kind <> 'web_store' OR verification = 'webstore_signature')
);
CREATE UNIQUE INDEX browser_extension_one_approved ON browser_extension_versions (extension_id) WHERE state = 'approved';
CREATE UNIQUE INDEX browser_extension_one_pending ON browser_extension_versions (extension_id) WHERE state = 'pending';

CREATE TABLE browser_extension_blocked_hosts (
  extension_id TEXT NOT NULL,
  service      TEXT NOT NULL,
  host         TEXT NOT NULL CHECK (length(host) <= 253),
  count        INTEGER NOT NULL CHECK (count > 0),
  first_at     TEXT NOT NULL,
  last_at      TEXT NOT NULL,
  PRIMARY KEY (extension_id, service, host)
);
`,
  },
];
