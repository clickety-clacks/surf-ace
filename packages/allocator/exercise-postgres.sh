#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
proof=$(mktemp -d "${EXERCISE_SCRATCH:-${TMPDIR:-/tmp}}/surf-ace-service.XXXXXXXX")
printf 'Service exercise files: %s\n' "$proof"
export proof
port() {
  node --input-type=module -e 'import net from "node:net"; const server=net.createServer().listen(0,"127.0.0.1",()=>{console.log(server.address().port);server.close()});'
}
primary_port=$(port)
witness_port=$(port)
while test "$primary_port" = "$witness_port"; do witness_port=$(port); done
for cluster in primary witness; do
  mkdir "$proof/$cluster-socket"
  initdb -D "$proof/$cluster" -A trust --no-locale > "$proof/$cluster-init.log"
  if test "$cluster" = primary; then pgport=$primary_port; else pgport=$witness_port; fi
  cat >> "$proof/$cluster/postgresql.conf" <<CONFIG
listen_addresses = '127.0.0.1'
port = $pgport
unix_socket_directories = '$proof/$cluster-socket'
shared_buffers = '96MB'
CONFIG
done
cleanup() {
  for cluster in primary witness; do
    if test -f "$proof/$cluster/postmaster.pid"; then
      pg_ctl -D "$proof/$cluster" -m fast -w stop
    fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for cluster in primary witness; do
  pg_ctl -D "$proof/$cluster" -l "$proof/$cluster.log" -w start
done
for database in fleet other stale retention; do createdb -h 127.0.0.1 -p "$primary_port" "$database"; done
for database in pin other_pin retention_pin; do createdb -h 127.0.0.1 -p "$witness_port" "$database"; done
cat > "$proof/primary-control" <<'CONTROL'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  start) pg_ctl -D "$proof/primary" -l "$proof/primary.log" -w start ;;
  stop) pg_ctl -D "$proof/primary" -m fast -w stop ;;
esac
CONTROL
chmod +x "$proof/primary-control"
export DATABASE_URL="postgresql://127.0.0.1:$primary_port/fleet"
export WITNESS_DATABASE_URL="postgresql://127.0.0.1:$witness_port/pin"
export SECOND_DATABASE_URL="postgresql://127.0.0.1:$primary_port/other"
export SECOND_WITNESS_DATABASE_URL="postgresql://127.0.0.1:$witness_port/other_pin"
export STALE_DATABASE_URL="postgresql://127.0.0.1:$primary_port/stale"
export RETENTION_DATABASE_URL="postgresql://127.0.0.1:$primary_port/retention"
export RETENTION_WITNESS_DATABASE_URL="postgresql://127.0.0.1:$witness_port/retention_pin"
export EXERCISE_STORE_CONTROL="$proof/primary-control"
node exercise-outbound.mjs > "$proof/exercise.out" 2> "$proof/exercise.trace"
cat "$proof/exercise.out"
