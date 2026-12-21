-- Migration number: 0023 	 2026-12-20T00:00:00.000Z

-- A feed_source is a place a feed is read from, and a feed_file one document
-- read there. Archive snapshots had bent that: each was a source of its own
-- with a single file (2,193 of 2,234 sources). Now every snapshot is a file of
-- one 'wayback' source per live URL, and each file says which period it proves
-- complete, so the gaps in a feed's history are a query (getCoverageGaps).
--
-- The Worker from before this migration keeps working on the result, since it
-- runs until the next deploy: every new column has a default or allows NULL,
-- and `archive` stays, set but no longer read. Drop it in a later migration.

-- live:    the publisher's current feed, refreshed hourly
-- pages:   older pages of it, served by the publisher (WordPress's ?paged=N)
-- wayback: the Wayback Machine's snapshots of it
ALTER TABLE feed_source ADD COLUMN kind TEXT NOT NULL DEFAULT 'live'
    CHECK (kind IN ('live', 'pages', 'wayback'));

-- Which source each snapshot's source folds into: the Wayback Machine's
-- listing of the live URL it is a copy of. A snapshot's own URL may differ from
-- the live one in scheme, www., port, case or query string, so the match is on
-- how it starts without those; failing that, it is the feed's primary source.
CREATE TABLE feed_source_fold (old_url TEXT PRIMARY KEY NOT NULL, new_url TEXT NOT NULL) STRICT;
WITH snapshot AS (
    SELECT feed_url, referenced_feed, substr(feed_url, instr(feed_url, 'id_/') + 4) AS original
    FROM feed_source WHERE archive = TRUE
), snapshot_bare AS (
    SELECT feed_url, referenced_feed, original,
           lower(replace(replace(replace(replace(original, 'https://', ''), 'http://', ''), 'www.', ''), ':80/', '/')) AS bare
    FROM snapshot
), live AS (
    SELECT feed_url, referenced_feed, primary_source,
           lower(rtrim(replace(replace(replace(feed_url, 'https://', ''), 'http://', ''), 'www.', ''), '/')) AS bare
    FROM feed_source WHERE archive = FALSE
), candidate AS (
    SELECT snapshot_bare.feed_url AS old_url,
           COALESCE(live.feed_url, snapshot_bare.original) AS live_url,
           ROW_NUMBER() OVER (
               PARTITION BY snapshot_bare.feed_url
               ORDER BY substr(snapshot_bare.bare, 1, length(live.bare)) = live.bare DESC, live.primary_source DESC, live.feed_url
           ) AS choice
    FROM snapshot_bare LEFT JOIN live ON live.referenced_feed = snapshot_bare.referenced_feed
)
INSERT INTO feed_source_fold (old_url, new_url)
SELECT old_url, 'https://web.archive.org/web/*/' || live_url FROM candidate WHERE choice = 1;

INSERT INTO feed_source (feed_url, referenced_feed, actively_updating, last_updated, last_fetched, archive, primary_source, kind)
SELECT fold.new_url, source.referenced_feed, FALSE, MAX(source.last_updated), MAX(source.last_fetched), TRUE, FALSE, 'wayback'
FROM feed_source AS source JOIN feed_source_fold AS fold ON fold.old_url = source.feed_url
GROUP BY fold.new_url, source.referenced_feed;

-- Rebuilt for its key: files of one source can now be read at the same moment,
-- so (feed_url, fetched_at) no longer identifies one.
CREATE TABLE feed_file_new (
    id INTEGER PRIMARY KEY,
    feed_url TEXT NOT NULL REFERENCES feed_source(feed_url) ON DELETE CASCADE ON UPDATE CASCADE,
    -- What was requested (a snapshot, a page); NULL when it was feed_url itself
    request_url TEXT,
    referenced_feed TEXT NOT NULL REFERENCES feed(guid) ON DELETE CASCADE ON UPDATE CASCADE,
    fetched_at TEXT NOT NULL,
    cached_file TEXT NOT NULL,
    sha256_hash TEXT UNIQUE NOT NULL,
    -- Every post the feed published from covers_from to covers_to is in this
    -- file. covers_from is NULL until the file has been measured, and equals
    -- covers_to when the file proves nothing (no dated items, not a feed).
    covers_from TEXT,
    covers_to TEXT
) STRICT;

INSERT INTO feed_file_new (feed_url, request_url, referenced_feed, fetched_at, cached_file, sha256_hash, covers_to)
SELECT COALESCE(fold.new_url, file.feed_url),
       fold.old_url,
       file.referenced_feed, file.fetched_at, file.cached_file, file.sha256_hash,
       -- a snapshot shows the feed as of its timestamp (YYYYMMDDhhmmss), which
       -- follows https://web.archive.org/web/
       CASE WHEN fold.old_url IS NULL THEN file.fetched_at
            ELSE substr(fold.old_url, 29, 4) || '-' || substr(fold.old_url, 33, 2) || '-' || substr(fold.old_url, 35, 2) || 'T' ||
                 substr(fold.old_url, 37, 2) || ':' || substr(fold.old_url, 39, 2) || ':' || substr(fold.old_url, 41, 2) || '.000Z'
       END
FROM feed_file AS file LEFT JOIN feed_source_fold AS fold ON fold.old_url = file.feed_url
ORDER BY file.fetched_at;

DROP TABLE feed_file;
ALTER TABLE feed_file_new RENAME TO feed_file;

-- The foreign key's: without it, deleting a source (just below, a couple of
-- thousand) reads every file to find the source's own. The old key covered it.
CREATE INDEX IF NOT EXISTS ix_feed_file__feed_url ON feed_file(feed_url);

DELETE FROM feed_source WHERE feed_url IN (SELECT old_url FROM feed_source_fold);
DROP TABLE feed_source_fold;

-- A feed's live sources, and whether it has others.
DROP INDEX IF EXISTS ix_feed_source__referenced_feed_archive;
CREATE INDEX IF NOT EXISTS ix_feed_source__referenced_feed_kind ON feed_source(referenced_feed, kind);

-- getFeedFilesForFeed orders a feed's files by fetched_at.
CREATE INDEX IF NOT EXISTS ix_feed_file__referenced_feed_fetched_at ON feed_file(referenced_feed, fetched_at);
-- Gaps read a feed's coverage in order; measuring finds the unmeasured file
-- (covers_from IS NULL) nearest a moment.
CREATE INDEX IF NOT EXISTS ix_feed_file__referenced_feed_coverage ON feed_file(referenced_feed, covers_from, covers_to);
