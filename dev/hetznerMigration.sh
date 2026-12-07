#!/bin/bash
# Migrates Redis, Postgres, and ClickHouse data from the GCE backend host to
# the Hetzner backend host over SSH:
#   - Postgres: streamed via pg_basebackup over SSH (no port 5432 exposure needed)
#   - Redis & ClickHouse: two-phase rsync over SSH
#
# Run this script ON the GCE backend host (as root / via sudo) so multi-TB data
# transfers directly from GCE -> Hetzner without hairpinning through a laptop.
#
# Recommended workflow (minimizes downtime for the 3.2 TB ClickHouse volume):
#   1. Online pre-sync (repeatable, zero downtime on GCE):
#        sudo HETZNER_HOST=<hetzner-ip> bash dev/hetznerMigration.sh sync
#   2. Final cutover (stops GCE services, runs consistent final sync, starts Hetzner):
#        sudo HETZNER_HOST=<hetzner-ip> bash dev/hetznerMigration.sh cutover
#
# Optional env vars:
#   HETZNER_HOST=""                          # required: target Hetzner IP or hostname
#   SSH_USER=root                            # SSH user on Hetzner
#   SSH_PORT=22                              # SSH port on Hetzner
#   SSH_KEY=""                               # optional path to SSH private key
#   SERVICES="redis postgres clickhouse"     # space-separated subset to migrate
#   DRY_RUN=0                                # set to 1 to preview without modifying data
#   START_BACKEND=1                          # set to 0 to leave backend.service stopped on Hetzner after cutover
#   RSYNC_EXTRA_ARGS=""                      # e.g. "--bwlimit=100M"
#   PG_USER=postgres                         # Postgres user for pg_basebackup
#   PG_PASSWORD=postgres                     # Postgres password for pg_basebackup
#   PG_BASEBACKUP_GZIP_LEVEL=1               # 1-9 for gzip compression, or 0 for uncompressed
#   PG_CUTOVER_METHOD=basebackup             # "basebackup" (default) or "rsync" (fast delta after prior sync)
#   PG_FORCE_FULL=0                          # set to 1 to force a full pg_basebackup even if backup_manifest exists
#   POSTGRES_IMAGE=postgres:19               # Docker image on Hetzner used for pg_combinebackup
#   REDIS_DIR=/var/lib/redis
#   POSTGRES_DIR=/var/lib/postgresql/data
#   POSTGRES_PGDATA=/var/lib/postgresql/data/pgdata-19
#   CLICKHOUSE_DIR=/var/lib/clickhouse

set -euo pipefail

MODE="${1:-}"
if [ "${MODE}" != "sync" ] && [ "${MODE}" != "cutover" ]; then
  echo "Usage: sudo HETZNER_HOST=<ip> bash $0 <sync|cutover>" >&2
  echo "  sync    - online pre-sync while GCE stays running (stops Hetzner target services)" >&2
  echo "  cutover - stops GCE services, runs consistent final rsync, starts Hetzner services" >&2
  exit 1
fi

HETZNER_HOST="${HETZNER_HOST:-}"
if [ -z "${HETZNER_HOST}" ]; then
  echo "Error: HETZNER_HOST is required" >&2
  exit 1
fi

SSH_USER="${SSH_USER:-root}"
SSH_PORT="${SSH_PORT:-22}"
SSH_KEY="${SSH_KEY:-}"
SERVICES="${SERVICES:-redis postgres clickhouse}"
DRY_RUN="${DRY_RUN:-0}"
START_BACKEND="${START_BACKEND:-1}"
RSYNC_EXTRA_ARGS="${RSYNC_EXTRA_ARGS:-}"
PG_USER="${PG_USER:-postgres}"
PG_PASSWORD="${PG_PASSWORD:-postgres}"
PG_BASEBACKUP_GZIP_LEVEL="${PG_BASEBACKUP_GZIP_LEVEL:-1}"
PG_CUTOVER_METHOD="${PG_CUTOVER_METHOD:-basebackup}"
PG_FORCE_FULL="${PG_FORCE_FULL:-0}"
POSTGRES_IMAGE="${POSTGRES_IMAGE:-postgres:19}"

REDIS_DIR="${REDIS_DIR:-/var/lib/redis}"
POSTGRES_DIR="${POSTGRES_DIR:-/var/lib/postgresql/data}"
POSTGRES_PGDATA="${POSTGRES_PGDATA:-${POSTGRES_DIR}/pgdata-19}"
CLICKHOUSE_DIR="${CLICKHOUSE_DIR:-/var/lib/clickhouse}"

SSH_OPTS=(
  -p "${SSH_PORT}"
  -o BatchMode=yes
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
  -o Compression=no
)
if [ -n "${SSH_KEY}" ]; then
  SSH_OPTS+=(-i "${SSH_KEY}")
fi

REMOTE="${SSH_USER}@${HETZNER_HOST}"

run_remote() {
  ssh "${SSH_OPTS[@]}" "${REMOTE}" "$@"
}

dir_for_service() {
  case "$1" in
    redis) echo "${REDIS_DIR}" ;;
    postgres) echo "${POSTGRES_DIR}" ;;
    clickhouse) echo "${CLICKHOUSE_DIR}" ;;
    *)
      echo "Unknown service: $1 (expected redis, postgres, or clickhouse)" >&2
      exit 1
      ;;
  esac
}

# Validate requested services up front
NEEDS_RSYNC=0
for svc in ${SERVICES}; do
  dir_for_service "${svc}" >/dev/null
  if [ "${svc}" != "postgres" ] || { [ "${MODE}" = "cutover" ] && [ "${PG_CUTOVER_METHOD}" = "rsync" ]; }; then
    NEEDS_RSYNC=1
  fi
done

if [ "${NEEDS_RSYNC}" = "1" ]; then
  # Ensure rsync is available locally and remotely
  if ! command -v rsync >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      echo "Installing rsync locally..."
      DEBIAN_FRONTEND=noninteractive apt-get update -y && apt-get install -y rsync
    else
      echo "Error: rsync is not installed on the GCE host." >&2
      echo "If on Container-Optimized OS (COS), run this script inside 'toolbox' after installing rsync." >&2
      exit 1
    fi
  fi

  echo "Checking SSH connectivity and rsync on ${REMOTE}..."
  run_remote 'command -v rsync >/dev/null 2>&1 || (DEBIAN_FRONTEND=noninteractive apt-get update -y && apt-get install -y rsync)'
else
  echo "Checking SSH connectivity to ${REMOTE}..."
  run_remote 'true'
fi

run_pg_basebackup() {
  local has_manifest=0
  if [ "${PG_FORCE_FULL}" != "1" ] && run_remote "[ -f '${POSTGRES_PGDATA}/backup_manifest' ]"; then
    has_manifest=1
  fi

  echo ""
  if [ "${has_manifest}" = "1" ]; then
    echo "=== Streaming incremental Postgres pg_basebackup -> ${REMOTE}:${POSTGRES_PGDATA} ==="
  else
    echo "=== Streaming full Postgres pg_basebackup -> ${REMOTE}:${POSTGRES_PGDATA} ==="
  fi

  if [ "${DRY_RUN}" = "1" ]; then
    local mode_label="full"
    [ "${has_manifest}" = "1" ] && mode_label="incremental"
    echo "[dry-run] Would stream ${mode_label} pg_basebackup from GCE postgres container to ${REMOTE}:${POSTGRES_PGDATA}"
    return 0
  fi

  # Ensure WAL summarization is enabled on GCE so subsequent backups can be incremental
  local wal_sum
  wal_sum="$(docker exec -e "PGPASSWORD=${PG_PASSWORD}" postgres psql -h 127.0.0.1 -U "${PG_USER}" -tAc "SHOW summarize_wal" | tr -d '[:space:]')"
  if [ "${wal_sum}" != "on" ]; then
    echo "Enabling summarize_wal = on on GCE Postgres (required for incremental basebackups)..."
    docker exec -e "PGPASSWORD=${PG_PASSWORD}" postgres psql -h 127.0.0.1 -U "${PG_USER}" -c "ALTER SYSTEM SET summarize_wal = on; SELECT pg_reload_conf();"
  fi

  local pg_uid pg_gid
  pg_uid="$(docker exec postgres id -u postgres 2>/dev/null || echo 999)"
  pg_gid="$(docker exec postgres id -g postgres 2>/dev/null || echo 999)"

  local bb_args=(-h 127.0.0.1 -U "${PG_USER}" -D - -Ft -X fetch --checkpoint=fast --progress)
  local tar_flags=(-xf -)
  if [ "${PG_BASEBACKUP_GZIP_LEVEL}" != "0" ]; then
    bb_args+=(-Z "${PG_BASEBACKUP_GZIP_LEVEL}")
    tar_flags=(-xzf -)
  fi

  if [ "${has_manifest}" = "1" ]; then
    echo "Copying backup_manifest from ${REMOTE}:${POSTGRES_PGDATA}/backup_manifest..."
    run_remote "cat '${POSTGRES_PGDATA}/backup_manifest'" | \
      docker exec -i postgres sh -c 'cat > /tmp/hetzner_backup_manifest'

    docker exec -e "PGPASSWORD=${PG_PASSWORD}" postgres \
      pg_basebackup "${bb_args[@]}" --incremental=/tmp/hetzner_backup_manifest | \
      run_remote "rm -rf '${POSTGRES_PGDATA}.inc' '${POSTGRES_PGDATA}.new' && mkdir -p '${POSTGRES_PGDATA}.inc' && tar ${tar_flags[*]} -C '${POSTGRES_PGDATA}.inc'"

    docker exec postgres rm -f /tmp/hetzner_backup_manifest >/dev/null 2>&1 || true

    echo "Combining base + incremental backup on ${REMOTE} with pg_combinebackup --link..."
    run_remote "docker run --rm -v '${POSTGRES_DIR}:${POSTGRES_DIR}' '${POSTGRES_IMAGE}' \
      pg_combinebackup --link -o '${POSTGRES_PGDATA}.new' '${POSTGRES_PGDATA}' '${POSTGRES_PGDATA}.inc' && \
      rm -rf '${POSTGRES_PGDATA}' '${POSTGRES_PGDATA}.inc' && \
      mv '${POSTGRES_PGDATA}.new' '${POSTGRES_PGDATA}' && \
      chown -R ${pg_uid}:${pg_gid} '${POSTGRES_PGDATA}' && \
      chmod 700 '${POSTGRES_PGDATA}'"
  else
    docker exec -e "PGPASSWORD=${PG_PASSWORD}" postgres pg_basebackup "${bb_args[@]}" | \
      run_remote "rm -rf '${POSTGRES_PGDATA}' && mkdir -p '${POSTGRES_PGDATA}' && tar ${tar_flags[*]} -C '${POSTGRES_PGDATA}' && chown -R ${pg_uid}:${pg_gid} '${POSTGRES_PGDATA}' && chmod 700 '${POSTGRES_PGDATA}'"
  fi
}

echo ""
echo "=== Disk usage (GCE source) ==="
for svc in ${SERVICES}; do
  dir="$(dir_for_service "${svc}")"
  df -h "${dir}" 2>/dev/null || echo "  (missing: ${dir})"
done

echo ""
echo "=== Disk usage (Hetzner target: ${HETZNER_HOST}) ==="
run_remote "for d in $(for svc in ${SERVICES}; do dir_for_service "${svc}"; done | tr '\n' ' '); do mkdir -p \"\$d\"; df -h \"\$d\"; done"

# Verify ClickHouse mount on Hetzner if migrating ClickHouse
for svc in ${SERVICES}; do
  if [ "${svc}" = "clickhouse" ]; then
    if ! run_remote "mountpoint -q '${CLICKHOUSE_DIR}'"; then
      echo "Error: ${CLICKHOUSE_DIR} is NOT a mountpoint on ${HETZNER_HOST}." >&2
      echo "Refusing to sync ClickHouse onto the root disk. Check var-lib-clickhouse.mount on Hetzner." >&2
      exit 1
    fi
  fi
done

# Build list of systemd units for selected services
UNIT_LIST=""
for svc in ${SERVICES}; do
  UNIT_LIST="${UNIT_LIST} ${svc}.service"
done

if [ "${DRY_RUN}" != "1" ]; then
  echo ""
  echo "Stopping target services on Hetzner (${HETZNER_HOST})..."
  run_remote "systemctl stop backend.service ${UNIT_LIST} 2>/dev/null || true"
fi

if [ "${MODE}" = "sync" ]; then
  # Trigger a fresh RDB snapshot on GCE before online Redis pre-sync
  for svc in ${SERVICES}; do
    if [ "${svc}" = "redis" ] && [ "${DRY_RUN}" != "1" ]; then
      echo "Triggering Redis BGSAVE on GCE..."
      docker exec redis redis-cli BGSAVE >/dev/null 2>&1 || true
    fi
  done
elif [ "${MODE}" = "cutover" ]; then
  if [ "${DRY_RUN}" != "1" ]; then
    echo ""
    echo "=== CUTOVER: Stopping GCE backend to quiesce writes ==="
    systemctl stop backend.service 2>/dev/null || true

    # If using pg_basebackup for cutover, run it while GCE postgres is still up (with backend stopped)
    for svc in ${SERVICES}; do
      if [ "${svc}" = "postgres" ] && [ "${PG_CUTOVER_METHOD}" = "basebackup" ]; then
        run_pg_basebackup
      fi
    done

    for svc in ${SERVICES}; do
      if [ "${svc}" = "redis" ]; then
        echo "Flushing Redis (SAVE) on GCE..."
        docker exec redis redis-cli SAVE >/dev/null 2>&1 || true
      fi
    done

    echo "Stopping GCE database services (${UNIT_LIST})..."
    systemctl stop ${UNIT_LIST} 2>/dev/null || true
    echo "Waiting for GCE containers to exit cleanly..."
    for svc in ${SERVICES}; do
      docker wait "${svc}" >/dev/null 2>&1 || true
    done
  fi
fi

RSYNC_SSH_CMD="ssh ${SSH_OPTS[*]}"
RSYNC_FLAGS=(
  -aHAX
  --numeric-ids
  --partial
  --delete
  --exclude=lost+found
  --info=progress2
)
if [ "${DRY_RUN}" = "1" ]; then
  RSYNC_FLAGS+=(--dry-run)
fi
if [ -n "${RSYNC_EXTRA_ARGS}" ]; then
  # shellcheck disable=SC2206
  RSYNC_FLAGS+=(${RSYNC_EXTRA_ARGS})
fi

for svc in ${SERVICES}; do
  if [ "${svc}" = "postgres" ]; then
    if [ "${MODE}" = "sync" ]; then
      run_pg_basebackup
      continue
    elif [ "${PG_CUTOVER_METHOD}" = "basebackup" ]; then
      # Already streamed above (before stopping GCE postgres) unless DRY_RUN=1
      if [ "${DRY_RUN}" = "1" ]; then
        run_pg_basebackup
      fi
      continue
    else
      dir="${POSTGRES_PGDATA}"
    fi
  else
    dir="$(dir_for_service "${svc}")"
  fi
  if [ ! -d "${dir}" ]; then
    echo "Error: source directory ${dir} does not exist on GCE" >&2
    exit 1
  fi
  echo ""
  echo "=== Syncing ${svc}: ${dir}/ -> ${REMOTE}:${dir}/ ==="
  rsync "${RSYNC_FLAGS[@]}" -e "${RSYNC_SSH_CMD}" "${dir}/" "${REMOTE}:${dir}/"
done

if [ "${MODE}" = "cutover" ] && [ "${DRY_RUN}" != "1" ]; then
  echo ""
  echo "=== Starting services on Hetzner (${HETZNER_HOST}) ==="
  run_remote "systemctl start ${UNIT_LIST}"

  echo "Waiting for database services to become ready on Hetzner..."
  for svc in ${SERVICES}; do
    case "${svc}" in
      postgres)
        run_remote 'for i in $(seq 1 30); do docker exec postgres pg_isready -U postgres >/dev/null 2>&1 && break; sleep 2; done; docker exec postgres pg_isready -U postgres'
        ;;
      redis)
        run_remote 'for i in $(seq 1 30); do docker exec redis redis-cli ping >/dev/null 2>&1 && break; sleep 2; done; docker exec redis redis-cli ping'
        ;;
      clickhouse)
        run_remote 'for i in $(seq 1 60); do docker exec clickhouse clickhouse-client --query "SELECT 1" >/dev/null 2>&1 && break; sleep 2; done; docker exec clickhouse clickhouse-client --query "SELECT version()"'
        ;;
    esac
  done

  if [ "${START_BACKEND}" = "1" ]; then
    echo "Starting backend.service on Hetzner..."
    run_remote "systemctl start backend.service"
  fi

  echo ""
  echo "Cutover complete! GCE services remain stopped to prevent split-brain writes."
  echo "Update DNS / load balancer to point to ${HETZNER_HOST}."
else
  echo ""
  echo "Online pre-sync complete (${SERVICES}). Re-run 'sync' to catch up, or run 'cutover' when ready."
fi
