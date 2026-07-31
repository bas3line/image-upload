CREATE TABLE IF NOT EXISTS images (
  checksum TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  public_url TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  etag TEXT NOT NULL,
  uploaded_at TEXT NOT NULL,
  workflow_id TEXT NOT NULL UNIQUE,
  verified_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS images_uploaded_at_idx ON images(uploaded_at DESC);

CREATE TABLE IF NOT EXISTS event_deliveries (
  event_id TEXT PRIMARY KEY,
  image_checksum TEXT NOT NULL,
  event_type TEXT NOT NULL,
  delivered_at TEXT NOT NULL
);
