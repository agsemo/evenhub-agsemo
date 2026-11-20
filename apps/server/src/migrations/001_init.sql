-- Initial schema. All timestamps are UTC ISO-8601 text with milliseconds and a trailing Z.
-- Telegram identifiers are decimal strings (never truncated to 32 bit).
-- A chat or group without topics has thread_id NULL in every table. The empty string is never stored.
-- Chat ids are an optional minus sign and a positive integer without leading zeros. Topic ids are positive integers.
-- Bearer tokens, poll secrets and pairing codes are stored only as SHA-256 hex hashes.
-- Retention: content columns (text, summaries, snapshots, payloads) are nulled by the retention job
-- and `purged_at` is set, while the content-free rows stay until their own expiry.

CREATE TABLE principals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  telegram_user_id TEXT NOT NULL UNIQUE
    CHECK (length(telegram_user_id) BETWEEN 1 AND 20 AND telegram_user_id NOT GLOB '*[^0-9]*'),
  display_name TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  scopes TEXT NOT NULL DEFAULT '["inbox:read","proposal:write","proposal:confirm","receipt:read","profile:delete"]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- One row per Telegram user who agreed to processing. It holds no message content.
CREATE TABLE consents (
  id TEXT PRIMARY KEY,
  telegram_user_id TEXT NOT NULL UNIQUE
    CHECK (length(telegram_user_id) BETWEEN 1 AND 20 AND telegram_user_id NOT GLOB '*[^0-9]*'),
  policy_version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

-- Which Telegram chat (and topic) is an allowed source for which owner.
CREATE TABLE source_bindings (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('telegram')),
  chat_id TEXT NOT NULL CHECK (length(chat_id) BETWEEN 1 AND 21 AND (chat_id GLOB '[1-9]*' OR chat_id GLOB '-[1-9]*') AND chat_id NOT GLOB '?*[^0-9]*'),
  -- NULL means the chat has no topic restriction.
  thread_id TEXT CHECK (thread_id IS NULL OR (length(thread_id) <= 20 AND thread_id GLOB '[1-9]*' AND thread_id NOT GLOB '*[^0-9]*')),
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX source_bindings_principal ON source_bindings (principal_id);
-- One live binding per chat and topic. Revoked rows stay for history and do not block a new binding.
-- COALESCE makes the NULL topic participate in uniqueness. Look bindings up with `thread_id IS ?`.
CREATE UNIQUE INDEX source_bindings_live ON source_bindings (source, chat_id, COALESCE(thread_id, '')) WHERE revoked_at IS NULL;

CREATE TABLE pairing_sessions (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  poll_secret_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'READY', 'CLAIMED', 'EXPIRED')),
  telegram_user_id TEXT CHECK (telegram_user_id IS NULL OR telegram_user_id NOT GLOB '*[^0-9]*'),
  principal_id TEXT REFERENCES principals (id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  bound_at TEXT,
  claimed_at TEXT
) STRICT;
CREATE INDEX pairing_sessions_expires ON pairing_sessions (expires_at);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
) STRICT;
CREATE INDEX sessions_principal ON sessions (principal_id);

-- Every update seen from Telegram, kept for dedupe. Text is stored only for accepted updates.
CREATE TABLE inbox_updates (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL CHECK (length(bot_id) BETWEEN 1 AND 20 AND bot_id NOT GLOB '*[^0-9]*'),
  update_id TEXT NOT NULL CHECK (length(update_id) BETWEEN 1 AND 20 AND update_id NOT GLOB '*[^0-9]*'),
  update_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'REJECTED')),
  chat_id TEXT CHECK (chat_id IS NULL OR (length(chat_id) <= 21 AND (chat_id GLOB '[1-9]*' OR chat_id GLOB '-[1-9]*') AND chat_id NOT GLOB '?*[^0-9]*')),
  thread_id TEXT CHECK (thread_id IS NULL OR (length(thread_id) <= 20 AND thread_id GLOB '[1-9]*' AND thread_id NOT GLOB '*[^0-9]*')),
  message_id TEXT CHECK (message_id IS NULL OR message_id NOT GLOB '*[^0-9]*'),
  author_id TEXT CHECK (author_id IS NULL OR author_id NOT GLOB '*[^0-9]*'),
  text TEXT,
  received_at TEXT NOT NULL,
  purged_at TEXT,
  UNIQUE (bot_id, update_id)
) STRICT;
CREATE INDEX inbox_updates_received ON inbox_updates (received_at);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  inbox_update_id TEXT REFERENCES inbox_updates (id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('telegram')),
  source_external_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL DEFAULT 1 CHECK (source_revision >= 1),
  author_id TEXT NOT NULL CHECK (length(author_id) BETWEEN 1 AND 20 AND author_id NOT GLOB '*[^0-9]*'),
  chat_id TEXT NOT NULL CHECK (length(chat_id) BETWEEN 1 AND 21 AND (chat_id GLOB '[1-9]*' OR chat_id GLOB '-[1-9]*') AND chat_id NOT GLOB '?*[^0-9]*'),
  thread_id TEXT CHECK (thread_id IS NULL OR (length(thread_id) <= 20 AND thread_id GLOB '[1-9]*' AND thread_id NOT GLOB '*[^0-9]*')),
  -- Content, nulled by retention.
  summary TEXT,
  evidence_json TEXT,
  -- JSON array of server-resolved targets (targetRef, chat, topic, reply message). Never sent to models.
  targets_json TEXT,
  notion_context_json TEXT,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'REVOKED', 'EXPIRED')),
  -- Bumped on every change so clients can poll cheaply.
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  purged_at TEXT,
  UNIQUE (owner_id, source, source_external_id)
) STRICT;
CREATE INDEX work_items_owner ON work_items (owner_id, status, created_at);
CREATE INDEX work_items_expires ON work_items (expires_at);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
  -- Session that requested the draft. Confirmation must come from a valid session of the same owner.
  created_by_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  state TEXT NOT NULL CHECK (state IN (
    'DRAFT', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'EXECUTING', 'SUCCEEDED', 'PARTIAL',
    'FAILED', 'UNKNOWN', 'CANCELLED', 'EXPIRED', 'INVALIDATED'
  )),
  policy_version TEXT NOT NULL,
  canonical_hash TEXT NOT NULL CHECK (length(canonical_hash) = 64 AND canonical_hash NOT GLOB '*[^0-9a-f]*'),
  -- Single-use confirmation nonce for the current revision.
  nonce TEXT NOT NULL,
  nonce_used_at TEXT,
  -- Immutable canonical snapshot of the current revision, nulled by retention.
  snapshot_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  purged_at TEXT
) STRICT;
CREATE INDEX proposals_owner ON proposals (owner_id, state);
CREATE INDEX proposals_work_item ON proposals (work_item_id);
CREATE INDEX proposals_expires ON proposals (state, expires_at);

-- At most one row per step, and a step is attempted at most once: there is no blind retry.
CREATE TABLE outbox_steps (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals (id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  step_type TEXT NOT NULL CHECK (step_type IN ('notion.create_task', 'telegram.reply')),
  ordinal INTEGER NOT NULL CHECK (ordinal IN (0, 1)),
  -- Exact request the worker sends, nulled by retention.
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
    'PENDING', 'SENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'SKIPPED'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 1),
  provider_ref TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (proposal_id, step_id),
  UNIQUE (proposal_id, step_type),
  UNIQUE (proposal_id, ordinal)
) STRICT;
CREATE INDEX outbox_steps_status ON outbox_steps (status, created_at);

-- Content-free result per step.
CREATE TABLE receipts (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals (id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  step_type TEXT NOT NULL CHECK (step_type IN ('notion.create_task', 'telegram.reply')),
  status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN')),
  provider_ref TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (proposal_id, step_id)
) STRICT;
CREATE INDEX receipts_expires ON receipts (expires_at);
