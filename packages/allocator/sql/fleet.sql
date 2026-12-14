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
