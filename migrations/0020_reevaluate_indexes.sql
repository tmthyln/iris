-- Migration number: 0020 	 2026-12-13T00:00:00.000Z

-- Indexes re-evaluated against the statements the Worker runs (#217), with
-- EXPLAIN QUERY PLAN on D1 itself. D1 keeps no planner statistics
-- (sqlite_stat1), so plans follow from the schema alone; don't run ANALYZE or
-- PRAGMA optimize without checking the stream queries again, as statistics
-- made SQLite read and sort every item for them.

-- Used by no query, yet it drew the planner into driving the stream queries'
-- later pages from `feed` and sorting every item of every feed.
DROP INDEX IF EXISTS ix_feed__last_updated;

-- (source_feed) alone repeats the start of (source_feed, date, guid); with
-- `finished` it also answers getFeeds' "has unread" from the index.
DROP INDEX IF EXISTS ix_feed_item__source_feed;
CREATE INDEX IF NOT EXISTS ix_feed_item__source_feed_finished ON feed_item(source_feed, finished);

-- Delta sync orders by (updated_at, guid); with guid in the index it reads
-- one page instead of sorting everything since `updated_since`.
DROP INDEX IF EXISTS ix_feed_item__updated_at;
CREATE INDEX IF NOT EXISTS ix_feed_item__updated_at_guid ON feed_item(updated_at, guid);

-- The bookmarks list and the "In progress" stream are small subsets in date
-- order: partial indexes in that order read only their own rows.
DROP INDEX IF EXISTS ix_feed_item__bookmarked;
CREATE INDEX IF NOT EXISTS ix_feed_item__bookmarked_date_guid ON feed_item(date DESC, guid DESC) WHERE bookmarked = TRUE;
CREATE INDEX IF NOT EXISTS ix_feed_item__in_progress_date_guid ON feed_item(date DESC, guid DESC) WHERE finished = FALSE AND progress > 0;

-- isPinnedAudio looks items up by their pinned file.
CREATE INDEX IF NOT EXISTS ix_feed_item__pinned_audio_key ON feed_item(pinned_audio_key) WHERE pinned_audio_key IS NOT NULL;

-- A feed's live sources (archive = FALSE) and whether it has archives
-- (archive = TRUE): feeds with many archive snapshots read them all otherwise.
DROP INDEX IF EXISTS ix_feed_source__referenced_feed;
CREATE INDEX IF NOT EXISTS ix_feed_source__referenced_feed_archive ON feed_source(referenced_feed, archive);

-- (feed_url) repeats the start of the primary key (feed_url, fetched_at).
DROP INDEX IF EXISTS ix_feed_file__feed_url;
-- getFeedFilesForFeed orders a feed's files by fetched_at.
DROP INDEX IF EXISTS ix_feed_file__referenced_feed;
CREATE INDEX IF NOT EXISTS ix_feed_file__referenced_feed_fetched_at ON feed_file(referenced_feed, fetched_at);

-- text_search (FTS5) cannot index its guid column, so finding an entity's row
-- read the whole table, on every persist. text_search_key maps each entity to
-- its row: id is the text_search rowid.
--
-- First drop the rows a lookup could never pick: duplicates (two persists of
-- one item racing between the lookup and the insert; the newest row is kept)
-- and rows whose entity no longer exists.
DELETE FROM text_search WHERE rowid NOT IN (
    SELECT MAX(rowid) FROM text_search GROUP BY table_name, guid
);
DELETE FROM text_search WHERE table_name = 'feed_item' AND guid NOT IN (SELECT guid FROM feed_item);
DELETE FROM text_search WHERE table_name = 'feed' AND guid NOT IN (SELECT guid FROM feed);

CREATE TABLE IF NOT EXISTS text_search_key (
    id INTEGER PRIMARY KEY,
    table_name TEXT NOT NULL,
    guid TEXT NOT NULL,
    UNIQUE (table_name, guid)
) STRICT;
INSERT INTO text_search_key (id, table_name, guid) SELECT rowid, table_name, guid FROM text_search;
