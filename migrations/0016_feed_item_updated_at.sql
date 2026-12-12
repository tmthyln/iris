-- Migration number: 0016 	 2026-12-12T00:00:00.000Z

-- A version for each feed item, so a client holding two copies of an item (a
-- list fetched before a PATCH landed, and the PATCH's result) keeps the newer
-- one. ISO 8601 UTC with milliseconds, the format the models write dates in.
--
-- Triggers keep it current for every writer (PATCH, ingest, summaries, pinned
-- audio) and bump it only when a column the client sees actually changes:
-- ingest upserts every item of a feed with ON CONFLICT DO UPDATE on each
-- refresh, which fires UPDATE triggers even when nothing differs.
-- content_hash and summary_source_hash are internal and don't count.
--
-- ALTER TABLE cannot add a column with a non-constant default, so new rows
-- get '' and the insert trigger stamps them.
ALTER TABLE feed_item ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

-- Keyset paging compares dates as text and builds cursors with
-- toISOString(), so every stored date must be in that one format. The models
-- have always written it; this catches any row written otherwise.
UPDATE feed_item
SET date = strftime('%Y-%m-%dT%H:%M:%fZ', date)
WHERE date IS NOT NULL
  AND strftime('%Y-%m-%dT%H:%M:%fZ', date) IS NOT NULL
  AND date IS NOT strftime('%Y-%m-%dT%H:%M:%fZ', date);

UPDATE feed_item SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

CREATE TRIGGER feed_item_updated_at_insert
AFTER INSERT ON feed_item
WHEN NEW.updated_at = ''
BEGIN
    UPDATE feed_item SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE guid = NEW.guid;
END;

-- The trigger's own UPDATE changes only updated_at, so the WHEN clause keeps
-- it from firing again even where recursive triggers are on.
CREATE TRIGGER feed_item_updated_at_update
AFTER UPDATE ON feed_item
WHEN OLD.season IS NOT NEW.season
  OR OLD.episode IS NOT NEW.episode
  OR OLD.title IS NOT NEW.title
  OR OLD.description IS NOT NEW.description
  OR OLD.link IS NOT NEW.link
  OR OLD.date IS NOT NEW.date
  OR OLD.enclosure_url IS NOT NEW.enclosure_url
  OR OLD.enclosure_length IS NOT NEW.enclosure_length
  OR OLD.enclosure_type IS NOT NEW.enclosure_type
  OR OLD.duration IS NOT NEW.duration
  OR OLD.duration_unit IS NOT NEW.duration_unit
  OR OLD.encoded_content IS NOT NEW.encoded_content
  OR OLD.keywords IS NOT NEW.keywords
  OR OLD.finished IS NOT NEW.finished
  OR OLD.progress IS NOT NEW.progress
  OR OLD.bookmarked IS NOT NEW.bookmarked
  OR OLD.pinned_audio_key IS NOT NEW.pinned_audio_key
  OR OLD.summary IS NOT NEW.summary
BEGIN
    UPDATE feed_item SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE guid = NEW.guid;
END;

-- For the later `updated_since` delta sync.
CREATE INDEX IF NOT EXISTS ix_feed_item__updated_at ON feed_item(updated_at);

-- Keyset paging orders by (date, guid); this replaces the date-only index.
DROP INDEX IF EXISTS ix_feed_item__date;
CREATE INDEX IF NOT EXISTS ix_feed_item__date_guid ON feed_item(date DESC, guid DESC);
CREATE INDEX IF NOT EXISTS ix_feed_item__source_feed_date_guid ON feed_item(source_feed, date, guid);
