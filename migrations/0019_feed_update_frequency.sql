-- Migration number: 0019 	 2026-11-30T00:00:00.000Z

-- feed.update_frequency was always 1 ("updates about once every 1 day"). It is
-- now the median number of days between a feed's recent posts, recomputed on
-- each refresh that brings new content, and NULL where that is unknown (fewer
-- than two separate updates), so the column becomes nullable. SQLite cannot
-- drop NOT NULL in place and rebuilding `feed` would cascade-delete everything
-- that references it, so the column is dropped and added again: its old values
-- carried no information.
ALTER TABLE feed DROP COLUMN update_frequency;
ALTER TABLE feed ADD COLUMN update_frequency REAL;

-- Backfill every feed at once, by the definition in updateFeedUpdateFrequency()
-- (src/services/crud.ts), which keeps it current from here on.
WITH recent AS (
    SELECT source_feed,
           julianday(date) AS day,
           ROW_NUMBER() OVER (PARTITION BY source_feed ORDER BY julianday(date) DESC) AS rn
    FROM feed_item
    WHERE julianday(date) <= julianday('now')
),
gaps AS (
    SELECT source_feed,
           day - LEAD(day) OVER (PARTITION BY source_feed ORDER BY rn) AS gap
    FROM recent WHERE rn <= 21
),
ranked AS (
    SELECT source_feed,
           gap,
           ROW_NUMBER() OVER (PARTITION BY source_feed ORDER BY gap) AS r,
           COUNT(*) OVER (PARTITION BY source_feed) AS n
    FROM gaps WHERE gap >= 1.0 / 24
)
UPDATE feed
SET update_frequency = (
    SELECT AVG(gap) FROM ranked
    WHERE ranked.source_feed = feed.guid AND r IN ((n + 1) / 2, (n + 2) / 2)
);
