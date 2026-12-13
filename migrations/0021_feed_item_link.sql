-- Migration number: 0021 	 2026-12-13T00:00:00.000Z

-- Links in an item's content to other items open them in the app (#134):
-- GET /api/feeditem/:guid/links looks the content's links up by `link`.
CREATE INDEX IF NOT EXISTS ix_feed_item__link ON feed_item(link);
