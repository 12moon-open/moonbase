-- Music popularity relay: what Last.fm and ListenBrainz say about an artist, an album or a track.
-- These tables are private. They are read only by POST /v1/popularity/*, never exported nor published.
-- Last.fm data stays out of the open dataset; ListenBrainz data (CC0) is kept apart so it could be one day.

-- One row per read of a source. `value` is the JSON kept (null when the source does not know it),
-- `fetched_at` the time of the last successful read (null before the first). A row is never deleted
-- because it is old: past 30 days it is queued again and served as it is until a new read succeeds.
CREATE TABLE lastfm_entries (
  key TEXT PRIMARY KEY,
  request TEXT NOT NULL,
  value TEXT,
  fetched_at INTEGER,
  queued_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 1,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX lastfm_entries_queue ON lastfm_entries (priority, queued_at) WHERE queued_at IS NOT NULL;

CREATE TABLE listenbrainz_entries (
  key TEXT PRIMARY KEY,
  request TEXT NOT NULL,
  value TEXT,
  fetched_at INTEGER,
  queued_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 1,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX listenbrainz_entries_queue ON listenbrainz_entries (priority, queued_at) WHERE queued_at IS NOT NULL;

-- State of each source: a pause after a refusal, a rate limit or failures, a lease so that two
-- scheduled runs never call the same source at once, and the number of queued rows (recounted daily).
CREATE TABLE popularity_sources (
  source TEXT PRIMARY KEY,
  paused_until INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  running_until INTEGER NOT NULL DEFAULT 0,
  queued INTEGER NOT NULL DEFAULT 0
);
INSERT INTO popularity_sources (source) VALUES ('lastfm'), ('listenbrainz');

-- Requests per address and hour, without the address: HMAC(day secret, address), as for stream measures.
-- Secrets older than a day are deleted, after which no marker can be matched to an address.
CREATE TABLE popularity_secrets (
  day TEXT PRIMARY KEY,
  secret TEXT NOT NULL
);
CREATE TABLE popularity_callers (
  marker TEXT PRIMARY KEY,
  hour INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  queued INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
