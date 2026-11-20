-- A work item has at most one proposal that can still be confirmed. A changed draft becomes a new
-- revision of that proposal instead of a second open one.
CREATE UNIQUE INDEX proposals_one_open_per_item ON proposals (work_item_id) WHERE state IN ('DRAFT', 'AWAITING_CONFIRMATION');

-- Lookups from the Telegram side: edits and revocations name a source message, not an item id.
CREATE INDEX work_items_source_message ON work_items (source, source_external_id);
