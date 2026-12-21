-- Migration number: 0024 	 2026-12-21T00:00:00.000Z

-- When a backfill last read this source to its end (src/services/backfill.ts).
-- For 'pages' that end is the feed's first post, so its history is then known
-- from the start; for 'wayback' it means every gap was tried. NULL for 'live'
-- sources, and while a backfill hasn't finished.
ALTER TABLE feed_source ADD COLUMN exhausted_at TEXT;
