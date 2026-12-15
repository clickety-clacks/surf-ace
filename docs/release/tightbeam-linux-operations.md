# Surf Ace fleet service on Linux

The server archive contains the foreground fleet service, the standalone CLI,
the fresh PostgreSQL schemas and a systemd service template. Verify the archive
with the release's SHA256SUMS before unpacking.

## First deployment

Install Node.js 24.3.0, the version verified for the Linux service package. The
archive relies on the host's Node.js runtime. For foreground launches, verify
that `node --version` reports `v24.3.0` on the service process's `PATH`.
The supplied systemd unit invokes `/usr/bin/node` directly. Before enabling
the unit, verify that `/usr/bin/node --version` reports the same version.

Prepare two empty PostgreSQL 16 databases. The primary stores fleet identity,
allocations and the annotation journal. The continuity witness must have
independent durable storage outside the primary database's restore boundary.
The service initializes its packaged fleet, witness and journal schemas.

Set `DATABASE_URL` and `WITNESS_DATABASE_URL` for the service process. Set
`HOST` and `PORT` to the deployment's service address and port, then run
`./bin/surf-ace-server` from the extracted archive. Read the JSON listening
event for the fleet ID and effective port. For systemd, the supplied
`surf-ace-server@.service` template uses
`bin/surf-ace-server start --config FILE`. Its configuration contains the same
four keys. Keep database connection settings in the service's own configuration.

The service advertises its fleet via Bonjour where available. Supply the
service URL at runtime through `SURF_ACE_URL` where multicast is unavailable.
Start the display and use the matching release's CLI and skill:

```sh
export SURF_ACE_URL='ws://<service-host>:<port>/ws'
./bin/surf-ace list
```

Verify the directory from a joined display before issuing commands. The
display's control session is outbound to the fleet service.

## Restart and upgrade

Stop the service with SIGTERM and wait for it to exit before starting the next
build. Preserve both databases and the configuration. Keep the display and
CLI profiles in their existing locations across replacement. Verify the same
fleet, pane addresses and persisted work through the packaged CLI.

## Recover a primary backup

Keep the continuity witness running on its independent durable state. Restore
the primary backup to separate storage for validation. The witness determines
whether that primary still has accepted allocation history. If ownership or
continuity cannot be established, leave publishing and routing suspended until
the correct primary is recovered. Restore and test against the preserved
witness head. Restoring an older witness alongside the primary would discard the
evidence needed to distinguish allocated and retired names.
