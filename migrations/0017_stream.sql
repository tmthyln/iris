-- Migration number: 0017 	 2026-12-13T00:00:00.000Z

-- Streams the user defines (docs/client-data-layer.md §2). The built-in
-- streams are code (src/lib/streams.ts); these sit alongside them.
--
-- filter_json is an ItemFilter, validated by parseItemFilter on every write
-- and upgraded when read, never SQL: the Worker builds its WHERE clause from
-- the parsed filter and binds only values. updated_at versions the stream,
-- and is part of its list's cache key, so editing a stream starts its list
-- afresh. origin is 'user' (later also 'suggested').
CREATE TABLE stream (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    filter_json TEXT NOT NULL,
    sort TEXT NOT NULL CHECK (sort IN ('date-desc', 'date-asc')),
    position INTEGER NOT NULL,
    origin TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;
