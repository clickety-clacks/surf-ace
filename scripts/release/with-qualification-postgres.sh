#!/usr/bin/env bash
set -euo pipefail

# Run only on a disposable test target with PostgreSQL's client and server binaries available.
pg_bin="$(pg_config --bindir)"
pg_scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/sapg.XXXXXX")"
cleanup() {
  for cluster in witness primary; do
    if [[ -f "$pg_scratch/$cluster/postmaster.pid" ]]; then
      "$pg_bin/pg_ctl" -D "$pg_scratch/$cluster" -m fast -w stop || true
    fi
  done
  rm -rf "$pg_scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_cluster() {
  local cluster="$1"
  local port
  port="$(node --input-type=module -e '
    import net from "node:net";
    const socket = net.createServer();
    socket.listen(0, "127.0.0.1", () => {
      console.log(socket.address().port);
      socket.close();
    });
  ')"
  "$pg_bin/initdb" -D "$pg_scratch/$cluster" -U surf_ace --auth=trust >&2
  "$pg_bin/pg_ctl" -D "$pg_scratch/$cluster" -l "$pg_scratch/$cluster.log" \
    -o "-h 127.0.0.1 -p $port -k $pg_scratch" -w start >&2
  for database in upgrade fresh; do
    "$pg_bin/createdb" -h 127.0.0.1 -p "$port" -U surf_ace "$database"
  done
  PG_PORT="$port"
}

start_cluster primary
primary_port="$PG_PORT"
start_cluster witness
witness_port="$PG_PORT"
export DATABASE_URL="postgresql://surf_ace@127.0.0.1:$primary_port/upgrade"
export WITNESS_DATABASE_URL="postgresql://surf_ace@127.0.0.1:$witness_port/upgrade"
export SURF_ACE_FRESH_DATABASE_URL="postgresql://surf_ace@127.0.0.1:$primary_port/fresh"
export SURF_ACE_FRESH_WITNESS_DATABASE_URL="postgresql://surf_ace@127.0.0.1:$witness_port/fresh"
"$@"
