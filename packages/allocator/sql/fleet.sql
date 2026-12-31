CREATE SEQUENCE IF NOT EXISTS outbound_installation_ids;
CREATE SEQUENCE IF NOT EXISTS outbound_object_ids;

CREATE TABLE IF NOT EXISTS outbound_fleet (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  id uuid NOT NULL,
  continuity_head uuid NOT NULL,
  allocation_revision bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS outbound_installations (
  id bigint PRIMARY KEY DEFAULT nextval('outbound_installation_ids'),
  highest_ref text NOT NULL DEFAULT '0',
  inventory jsonb,
  confirmed_revision bigint
);

CREATE TABLE IF NOT EXISTS outbound_objects (
  installation_id bigint NOT NULL REFERENCES outbound_installations,
  ref text NOT NULL,
  object_id bigint UNIQUE,
  kind text CHECK (kind IN ('window', 'pane')),
  parent_id bigint REFERENCES outbound_objects (object_id),
  window_label text,
  pane_label bigint,
  retired boolean NOT NULL DEFAULT false,
  published boolean NOT NULL DEFAULT false,
  PRIMARY KEY (installation_id, ref)
);

CREATE UNIQUE INDEX IF NOT EXISTS outbound_window_labels
  ON outbound_objects (window_label) WHERE NOT retired;
CREATE UNIQUE INDEX IF NOT EXISTS outbound_pane_labels
  ON outbound_objects (pane_label) WHERE NOT retired;

CREATE TABLE IF NOT EXISTS outbound_pane_parents (
  pane_id bigint NOT NULL REFERENCES outbound_objects (object_id),
  window_id bigint NOT NULL REFERENCES outbound_objects (object_id),
  PRIMARY KEY (pane_id, window_id)
);

-- Authoritative Notes state. No reader, journal budget or feed cursor owns it.
CREATE TABLE IF NOT EXISTS notes_heads (
  fleet_id text PRIMARY KEY,
  sequence bigint NOT NULL DEFAULT 0,
  feed_floor bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS notes (
  fleet_id text NOT NULL,
  note_id text NOT NULL,
  latest_revision_id text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  closed_at bigint,
  PRIMARY KEY (fleet_id, note_id)
);
CREATE TABLE IF NOT EXISTS notes_revisions (
  fleet_id text NOT NULL,
  revision_id text NOT NULL,
  note_id text NOT NULL,
  parent_revision_id text,
  content jsonb NOT NULL,
  PRIMARY KEY (fleet_id, revision_id),
  FOREIGN KEY (fleet_id, note_id) REFERENCES notes ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS notes_blobs (
  fleet_id text NOT NULL,
  sha256 text NOT NULL,
  bytes bytea NOT NULL,
  PRIMARY KEY (fleet_id, sha256)
);
CREATE TABLE IF NOT EXISTS notes_revision_blobs (
  fleet_id text NOT NULL,
  revision_id text NOT NULL,
  sha256 text NOT NULL,
  PRIMARY KEY (fleet_id, revision_id, sha256),
  FOREIGN KEY (fleet_id, revision_id) REFERENCES notes_revisions ON DELETE CASCADE,
  FOREIGN KEY (fleet_id, sha256) REFERENCES notes_blobs
);
CREATE TABLE IF NOT EXISTS notes_requests (
  fleet_id text NOT NULL,
  request_id text NOT NULL,
  note_id text NOT NULL,
  revision_id text NOT NULL,
  view_id text,
  conversation_ref text,
  unassigned boolean NOT NULL,
  created_at bigint NOT NULL,
  responder_id text,
  accepted_at bigint,
  answered boolean NOT NULL DEFAULT false,
  PRIMARY KEY (fleet_id, request_id),
  FOREIGN KEY (fleet_id, note_id) REFERENCES notes ON DELETE CASCADE,
  FOREIGN KEY (fleet_id, revision_id) REFERENCES notes_revisions
);
CREATE TABLE IF NOT EXISTS notes_replies (
  fleet_id text NOT NULL,
  reply_id text NOT NULL,
  request_id text NOT NULL,
  responder_id text NOT NULL,
  text text NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (fleet_id, reply_id),
  FOREIGN KEY (fleet_id, request_id) REFERENCES notes_requests ON DELETE CASCADE
);
-- Minimal write tombstones survive history expiry: a late retry must not
-- recreate a request/reply or resurrect a closed note after its retention.
CREATE TABLE IF NOT EXISTS notes_receipts (
  fleet_id text NOT NULL,
  operation text NOT NULL,
  entity_id text NOT NULL,
  digest text NOT NULL,
  committed_at bigint NOT NULL,
  sequence bigint NOT NULL,
  PRIMARY KEY (fleet_id, operation, entity_id)
);
-- Coalesced derived feed. Replacing an entry advances feed_floor so readers
-- can recover by snapshot. No acknowledgement or consumer can retain a row.
CREATE TABLE IF NOT EXISTS notes_changes (
  fleet_id text NOT NULL,
  note_id text NOT NULL,
  sequence bigint NOT NULL,
  PRIMARY KEY (fleet_id, note_id),
  FOREIGN KEY (fleet_id, note_id) REFERENCES notes ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS notes_closed ON notes (fleet_id, closed_at) WHERE closed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_outstanding ON notes_requests (fleet_id, created_at) WHERE NOT answered;

-- Acceptance ownership is independent of the captured conversation route.
ALTER TABLE notes_requests ADD COLUMN IF NOT EXISTS acceptance_id text;
ALTER TABLE notes_requests ADD COLUMN IF NOT EXISTS accepting_conversation_ref text;
ALTER TABLE notes_replies ADD COLUMN IF NOT EXISTS acceptance_id text;
ALTER TABLE notes_receipts ADD COLUMN IF NOT EXISTS applied boolean NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS notes_acceptances (
  fleet_id text NOT NULL,
  request_id text NOT NULL,
  acceptance_id text NOT NULL,
  responder_id text NOT NULL,
  accepting_conversation_ref text,
  accepted_at bigint NOT NULL,
  retired_at bigint,
  PRIMARY KEY (fleet_id, request_id, acceptance_id),
  FOREIGN KEY (fleet_id, request_id) REFERENCES notes_requests ON DELETE CASCADE
);
-- Empty internal ID represents the one legacy claim, whose receipt remains
-- keyed by requestId. New explicit claims have their own permanent IDs.
INSERT INTO notes_acceptances(fleet_id,request_id,acceptance_id,responder_id,accepting_conversation_ref,accepted_at)
  SELECT fleet_id,request_id,COALESCE(acceptance_id,''),responder_id,accepting_conversation_ref,accepted_at
  FROM notes_requests WHERE responder_id IS NOT NULL
  ON CONFLICT DO NOTHING;

-- Explicit source-to-revision links are independent of the canonical journal
-- payload and remain as minimal retry/alias identity metadata after expiry.
CREATE TABLE IF NOT EXISTS notes_journal_links (
  fleet_id text NOT NULL,
  installation_id text NOT NULL,
  source_epoch text NOT NULL,
  source_event_id text NOT NULL,
  note_id text NOT NULL,
  revision_id text NOT NULL,
  view_id text,
  legacy_note_id text NOT NULL,
  frame_id text,
  linked boolean NOT NULL DEFAULT false,
  PRIMARY KEY (fleet_id, installation_id, source_epoch, source_event_id),
  UNIQUE (fleet_id, legacy_note_id)
);
-- Keep the immutable source binding separate from the coalesced feed family.
ALTER TABLE notes_journal_links ADD COLUMN IF NOT EXISTS canonical_note_id text;
UPDATE notes_journal_links SET canonical_note_id=note_id WHERE canonical_note_id IS NULL;
ALTER TABLE notes_journal_links ALTER COLUMN canonical_note_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS notes_journal_family ON notes_journal_links(fleet_id,canonical_note_id);
CREATE INDEX IF NOT EXISTS notes_journal_note ON notes_journal_links(fleet_id,note_id);
CREATE INDEX IF NOT EXISTS notes_journal_frame ON notes_journal_links(fleet_id,frame_id);
CREATE INDEX IF NOT EXISTS notes_legacy_frame ON notes_revisions
  (fleet_id,(content #>> '{legacy,record,frame,frameId}')) WHERE content ? 'legacy';
CREATE INDEX IF NOT EXISTS notes_local_frame ON notes_revisions
  (fleet_id,(content #>> '{legacy,record,frameId}')) WHERE content ? 'legacy';
-- Original legacy projections attached to linked Notes remain readable without
-- their feed entry. Their lifetime follows the authoritative note, not readers.
CREATE TABLE IF NOT EXISTS notes_journal_material (
  fleet_id text NOT NULL,
  installation_id text NOT NULL,
  source_epoch text NOT NULL,
  source_event_id text NOT NULL,
  note_id text NOT NULL,
  revision_id text NOT NULL,
  view_id text,
  source_id text NOT NULL,
  window_id text,
  pane_id text,
  committed_at bigint NOT NULL,
  record jsonb NOT NULL,
  PRIMARY KEY(fleet_id,installation_id,source_epoch,source_event_id),
  FOREIGN KEY(fleet_id,note_id) REFERENCES notes ON DELETE CASCADE
);
-- Retain each original identity's closure metadata after family history expires.
-- It prevents resurrecting that same identity, never closes another member.
ALTER TABLE notes_receipts ADD COLUMN IF NOT EXISTS archived_note_id text;
ALTER TABLE notes_receipts ADD COLUMN IF NOT EXISTS archived_closed_at bigint;
CREATE INDEX IF NOT EXISTS notes_archived_identity ON notes_receipts(fleet_id,archived_note_id)
  WHERE archived_closed_at IS NOT NULL;
