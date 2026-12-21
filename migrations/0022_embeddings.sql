-- Migration number: 0022 	 2026-12-20T00:00:00.000Z

-- Semantic search ("Find", #224). An item's text and transcripts are cut into
-- chunks, each embedded into the Vectorize index (binding EMBEDDINGS) under
-- its row id here, so a query's matches lead back to the item, the chunk's
-- text (shown as the snippet) and, for a transcript, where in the episode it
-- starts.
CREATE TABLE embedding_chunk (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_item_guid TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('item', 'transcript')),
    chunk_index INTEGER NOT NULL,
    text TEXT NOT NULL,
    start_seconds REAL
) STRICT;

CREATE INDEX ix_embedding_chunk__feed_item_guid ON embedding_chunk(feed_item_guid);

-- The hash of what the item's chunks were embedded from (the embedding
-- version, its text and its transcript), so unchanged items are not embedded
-- again and changed ones are. No client sees it, so it doesn't move updated_at.
ALTER TABLE feed_item ADD COLUMN embedding_source_hash TEXT;
