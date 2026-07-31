ALTER TABLE images RENAME TO media;
DROP INDEX IF EXISTS images_uploaded_at_idx;
ALTER TABLE media ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'image'
  CHECK (media_kind IN ('image', 'video'));
CREATE INDEX IF NOT EXISTS media_uploaded_at_idx ON media(uploaded_at DESC);
