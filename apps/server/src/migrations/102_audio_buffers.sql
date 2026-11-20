-- Short-lived holding area for raw audio that must outlive a single request. Nothing is stored here
-- by default. The retention job deletes rows after RETENTION_AUDIO_MINUTES (at most one hour).
CREATE TABLE audio_buffers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX audio_buffers_created ON audio_buffers (created_at);
CREATE INDEX audio_buffers_owner ON audio_buffers (owner_id);
