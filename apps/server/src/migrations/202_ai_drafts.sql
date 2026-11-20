-- AI drafting. Three things the planner needs to keep across requests and restarts.

-- Drafted turns per owner and UTC day. The daily limit is read and raised in one transaction, so it holds
-- across restarts and parallel requests. Rows go with the owner when the profile is deleted.
CREATE TABLE ai_turn_usage (
  owner_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  day TEXT NOT NULL CHECK (length(day) = 10),
  turns INTEGER NOT NULL CHECK (turns >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, day)
) STRICT;

-- How a proposal was drafted: provider, the model that answered, the prompt version, the provider request id
-- and whether a corrective call was needed. No prompt, source or output text. Null for a template draft.
ALTER TABLE proposals ADD COLUMN planner_trace_json TEXT;

-- The claims the model made, shown on the preview. They are derived from message text, so they are removed
-- together with the snapshot when retention or a forget request purges the content.
ALTER TABLE proposals ADD COLUMN draft_claims_json TEXT;

CREATE TRIGGER proposals_purge_draft_claims
AFTER UPDATE OF snapshot_json ON proposals
WHEN NEW.snapshot_json IS NULL AND OLD.snapshot_json IS NOT NULL
BEGIN
  UPDATE proposals SET draft_claims_json = NULL WHERE id = NEW.id;
END;
