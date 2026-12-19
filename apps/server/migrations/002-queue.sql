-- Relay scheduler & run queue state (migration 2).
-- Tracks atomic run claims, provider event deduplication, and structured
-- transcript summaries. Raw terminal bytes are never stored here.

CREATE TABLE run_claims (
  run_id TEXT PRIMARY KEY REFERENCES runs (id),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts (id),
  worker_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('claimed', 'launching', 'running')),
  claimed_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  timeout_at TEXT NOT NULL
) STRICT;
CREATE INDEX run_claims_expiry ON run_claims (lease_expires_at, timeout_at);

CREATE TABLE provider_events (
  attempt_id TEXT NOT NULL REFERENCES attempts (id),
  provider_event_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, provider_event_id)
) STRICT;

CREATE TABLE attempt_transcripts (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts (id),
  summary TEXT NOT NULL,
  entries TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
