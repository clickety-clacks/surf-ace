CREATE TABLE IF NOT EXISTS outbound_fleet_witness (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  fleet_id uuid NOT NULL,
  accepted_head uuid,
  prepared_head uuid,
  directory_revision bigint NOT NULL DEFAULT 1
);
