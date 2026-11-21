-- Confirmed external action steps per UTC day. Personal rows are deleted on /forget;
-- global rows contain only date and aggregate count and remain as the churn defense.
CREATE TABLE demo_write_usage (
  owner_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  day TEXT NOT NULL CHECK (length(day) = 10),
  writes INTEGER NOT NULL CHECK (writes >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, day)
) STRICT;

CREATE TABLE demo_write_global_usage (
  day TEXT PRIMARY KEY CHECK (length(day) = 10),
  writes INTEGER NOT NULL CHECK (writes >= 0),
  updated_at TEXT NOT NULL
) STRICT;
