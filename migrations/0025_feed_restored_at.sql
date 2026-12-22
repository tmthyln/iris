-- Migration number: 0025 	 2026-12-22T00:00:00.000Z

-- When an archived feed (active = FALSE) was last restored. Until a source has
-- been read since then, what it brings is from the time the feed was archived,
-- and isn't notified about (refreshFeed in src/services/flows.ts). NULL for a
-- feed that was never archived.
ALTER TABLE feed ADD COLUMN restored_at TEXT;
