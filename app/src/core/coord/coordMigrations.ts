import type { Migration } from '../store/Store';

export const COORD_MODULE = 'coord';

/**
 * Module `coord`, migration 1 (0050 section 5.7), after the tree, inbox and access migrations: the resource definitions, the
 * history of ended leases, the messages between sessions with their deliveries and the muted senders, and the facts the module
 * keeps about its own rows. Leases that have not ended live in memory only.
 */
export const coordMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE coord_resources (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 32 AND id GLOB '[a-z]*' AND id NOT GLOB '*[^a-z0-9-]*'),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 60),
  kind TEXT NOT NULL CHECK (kind IN ('exclusive', 'counted')),
  unit TEXT CHECK (unit IS NULL OR unit IN ('MiB', 'count')),
  capacity INTEGER CHECK (capacity IS NULL OR capacity >= 1),
  max_amount INTEGER CHECK (max_amount IS NULL OR max_amount >= 1),
  measure TEXT NOT NULL CHECK (json_valid(measure)),
  advice TEXT CHECK (advice IS NULL OR length(advice) <= 500),
  default_hold_minutes INTEGER NOT NULL DEFAULT 30 CHECK (default_hold_minutes BETWEEN 1 AND 1440),
  max_hold_minutes INTEGER NOT NULL DEFAULT 120 CHECK (max_hold_minutes BETWEEN 1 AND 1440),
  idle_release_minutes INTEGER DEFAULT 5 CHECK (idle_release_minutes IS NULL OR idle_release_minutes BETWEEN 1 AND 240),
  yield_grace_minutes INTEGER DEFAULT 2 CHECK (yield_grace_minutes IS NULL OR yield_grace_minutes BETWEEN 1 AND 60),
  folder_id TEXT REFERENCES tree_nodes(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL UNIQUE,
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'app', 'agent_proposal')),
  created_at TEXT NOT NULL,
  CHECK ((kind = 'exclusive') = (unit IS NULL)),
  CHECK (kind = 'counted' OR (capacity IS NULL AND max_amount IS NULL)),
  CHECK (default_hold_minutes <= max_hold_minutes)
);

CREATE TABLE coord_lease_log (
  lease_id TEXT PRIMARY KEY,
  parts TEXT NOT NULL CHECK (json_valid(parts)),
  holder_kind TEXT NOT NULL CHECK (holder_kind IN ('session', 'app', 'user')),
  holder_session_id TEXT,
  holder_label TEXT,
  holder_run_id TEXT,
  reason TEXT NOT NULL CHECK (length(reason) <= 140),
  requested_at TEXT NOT NULL,
  granted_at TEXT,
  ended_at TEXT NOT NULL,
  end_reason TEXT NOT NULL CHECK (end_reason IN ('released', 'session_ended', 'max_hold', 'idle', 'user',
                                                 'claim_lapsed', 'resource_removed', 'app_stopped', 'holder_lost')),
  reported_use INTEGER CHECK (reported_use IS NULL OR reported_use >= 0),
  user_message TEXT CHECK (user_message IS NULL OR length(user_message) <= 500),
  CHECK ((holder_kind = 'session') = (holder_session_id IS NOT NULL)),
  CHECK ((holder_kind = 'app') = (holder_label IS NOT NULL)),
  CHECK (granted_at IS NOT NULL OR end_reason IN ('released', 'session_ended', 'claim_lapsed', 'resource_removed', 'user', 'app_stopped'))
);
CREATE INDEX coord_lease_log_by_end ON coord_lease_log (ended_at);

CREATE TABLE coord_messages (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE CHECK (seq >= 1),
  from_session_id TEXT NOT NULL,
  from_title TEXT NOT NULL CHECK (length(from_title) BETWEEN 1 AND 140),
  to_address TEXT NOT NULL CHECK (json_valid(to_address)),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 140),
  body TEXT NOT NULL CHECK (length(body) <= 4000),
  reply_to TEXT REFERENCES coord_messages(id) ON DELETE SET NULL,
  sent_at TEXT NOT NULL
);
CREATE INDEX coord_messages_by_reply ON coord_messages (reply_to);
CREATE INDEX coord_messages_by_sent ON coord_messages (sent_at);
CREATE INDEX coord_messages_by_sender ON coord_messages (from_session_id, sent_at);

CREATE TABLE coord_message_recipients (
  message_id TEXT NOT NULL REFERENCES coord_messages(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read', 'dropped')),
  read_at TEXT,
  PRIMARY KEY (message_id, session_id),
  CHECK ((state = 'read') = (read_at IS NOT NULL))
);
CREATE INDEX coord_unread ON coord_message_recipients (session_id, state);

CREATE TABLE coord_muted_senders (
  session_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE coord_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
];
