CREATE TABLE IF NOT EXISTS annotation_heads (
  fleet_id text PRIMARY KEY,
  epoch text NOT NULL,
  head bigint NOT NULL DEFAULT 0,
  first_retained bigint NOT NULL DEFAULT 1,
  record_count bigint NOT NULL DEFAULT 0,
  record_bytes bigint NOT NULL DEFAULT 0,
  metadata_rows bigint NOT NULL DEFAULT 0,
  metadata_bytes bigint NOT NULL DEFAULT 0,
  max_journal_records bigint NOT NULL DEFAULT 100000,
  max_journal_and_metadata_bytes bigint NOT NULL DEFAULT 1073741824,
  max_source_metadata_rows bigint NOT NULL DEFAULT 1000000
);

CREATE TABLE IF NOT EXISTS annotation_sources (
  fleet_id text NOT NULL,
  installation_id text NOT NULL,
  source_epoch text NOT NULL,
  window_ref text NOT NULL,
  source_id text NOT NULL,
  accepted_through bigint NOT NULL,
  PRIMARY KEY (fleet_id, installation_id, source_epoch, window_ref)
);

-- Keep the receipt even when its deliverable payload is compacted.
CREATE TABLE IF NOT EXISTS annotation_receipts (
  fleet_id text NOT NULL,
  sequence bigint NOT NULL,
  installation_id text NOT NULL,
  source_epoch text NOT NULL,
  window_ref text NOT NULL,
  source_sequence bigint NOT NULL,
  lost_from_sequence bigint,
  source_event_id text NOT NULL,
  source_id text NOT NULL,
  canonical_digest text NOT NULL,
  canonical_length integer NOT NULL,
  receipt_bytes integer NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (fleet_id, sequence),
  UNIQUE (fleet_id, installation_id, source_epoch, window_ref, source_sequence),
  UNIQUE (fleet_id, installation_id, source_epoch, source_event_id)
);

CREATE TABLE IF NOT EXISTS annotation_payloads (
  fleet_id text NOT NULL,
  sequence bigint NOT NULL,
  record jsonb NOT NULL,
  window_id text,
  pane_id text,
  image bytea,
  PRIMARY KEY (fleet_id, sequence),
  FOREIGN KEY (fleet_id, sequence) REFERENCES annotation_receipts (fleet_id, sequence)
);

CREATE TABLE IF NOT EXISTS annotation_consumers (
  fleet_id text NOT NULL,
  consumer_id text NOT NULL,
  initial_epoch text NOT NULL,
  initial_sequence bigint NOT NULL,
  ack_sequence bigint,
  last_gap_id text,
  lease_id text,
  lease_connected boolean NOT NULL DEFAULT false,
  retired_at timestamptz,
  retirement jsonb,
  PRIMARY KEY (fleet_id, consumer_id)
);
