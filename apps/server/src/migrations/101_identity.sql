-- Identity additions: soft deletion of principals and failed pairing attempts.

-- A forgotten principal that still owns outbox steps which were already sending or finished stays as
-- a tombstone (no Telegram identity, no name, no scopes) until those rows expire. Otherwise the row
-- is deleted outright.
ALTER TABLE principals ADD COLUMN deleted_at TEXT;

-- One row per failed /pair attempt. It stores who failed and when, never the code that was typed.
-- Drives the per-user lock and the global brute-force guard.
CREATE TABLE pairing_failures (
  id INTEGER PRIMARY KEY,
  telegram_user_id TEXT NOT NULL CHECK (length(telegram_user_id) BETWEEN 1 AND 20 AND telegram_user_id NOT GLOB '*[^0-9]*'),
  attempted_at TEXT NOT NULL
) STRICT;
CREATE INDEX pairing_failures_user ON pairing_failures (telegram_user_id, attempted_at);
CREATE INDEX pairing_failures_time ON pairing_failures (attempted_at);
