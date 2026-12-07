#!/bin/bash
# Upgrades Postgres on the GCE backend host (from postgres:9.5 to the latest
# major version, default postgres:19) using Docker-only parallel pg_dump and
# pg_restore. Works on both Container-Optimized OS (COS) and Ubuntu without
# requiring host PostgreSQL packages, and avoids glibc collation index
# corruption across the 9.5 -> 19 jump.
#
# Run ON the GCE backend host as root / via sudo:
#   sudo bash dev/gcePostgresUpgrade.sh
#
# Optional env vars:
#   TARGET_VERSION=19                     # target postgres Docker major version
#   OLD_DATA_ROOT=/var/lib/postgresql/data
#   NEW_DATA_ROOT=/var/lib/postgresql/data # point at a new mounted disk if space is tight
#   NEW_PGDATA=<NEW_DATA_ROOT>/pgdata-<TARGET_VERSION>
#   DUMP_DIR=<NEW_DATA_ROOT>/pg_dump_<TARGET_VERSION>
#   PG_USER=postgres
#   PG_PASSWORD=postgres
#   PG_DATABASES="yasp"                   # space-separated databases to migrate
#   JOBS=$(nproc)                         # parallel workers for pg_dump / pg_restore
#   NEW_PORT=5433                         # temporary port used during restore
#   STOP_BACKEND=1                        # stop backend.service during upgrade to prevent writes
#   UPDATE_SYSTEMD=1                      # rewrite /etc/systemd/system/postgres.service and start it
#   SKIP_DUMP=0                           # set to 1 to reuse an existing DUMP_DIR and restart only the restore phase
#   FORCE=0                               # set to 1 to overwrite an existing NEW_PGDATA (and DUMP_DIR when SKIP_DUMP=0)

set -euo pipefail

TARGET_VERSION="${TARGET_VERSION:-19}"
TARGET_IMAGE="postgres:${TARGET_VERSION}"
OLD_DATA_ROOT="${OLD_DATA_ROOT:-/var/lib/postgresql/data}"
NEW_DATA_ROOT="${NEW_DATA_ROOT:-${OLD_DATA_ROOT}}"
NEW_PGDATA="${NEW_PGDATA:-${NEW_DATA_ROOT}/pgdata-${TARGET_VERSION}}"
DUMP_DIR="${DUMP_DIR:-${NEW_DATA_ROOT}/pg_dump_${TARGET_VERSION}}"
PG_USER="${PG_USER:-postgres}"
PG_PASSWORD="${PG_PASSWORD:-postgres}"
PG_DATABASES="${PG_DATABASES:-yasp}"
JOBS="${JOBS:-$(nproc)}"
NEW_PORT="${NEW_PORT:-5433}"
STOP_BACKEND="${STOP_BACKEND:-1}"
UPDATE_SYSTEMD="${UPDATE_SYSTEMD:-1}"
SKIP_DUMP="${SKIP_DUMP:-0}"
FORCE="${FORCE:-0}"

cleanup_temp_container() {
  docker rm -f postgres-upgrade >/dev/null 2>&1 || true
}
trap cleanup_temp_container EXIT

echo "=== Preflight checks ==="
echo "Target image:   ${TARGET_IMAGE}"
echo "Old data root:  ${OLD_DATA_ROOT}"
echo "New PGDATA:     ${NEW_PGDATA}"
echo "Dump directory: ${DUMP_DIR}"
echo "Databases:      ${PG_DATABASES}"
echo "Parallel jobs:  ${JOBS}"

mkdir -p "${NEW_DATA_ROOT}"
df -h "${OLD_DATA_ROOT}" "${NEW_DATA_ROOT}"

if [ -d "${NEW_PGDATA}" ] && [ -n "$(ls -A "${NEW_PGDATA}" 2>/dev/null)" ]; then
  if [ "${FORCE}" != "1" ]; then
    echo "Error: ${NEW_PGDATA} already exists and is non-empty. Set FORCE=1 to overwrite." >&2
    exit 1
  fi
  rm -rf "${NEW_PGDATA}"
fi

if [ "${SKIP_DUMP}" = "1" ]; then
  if [ ! -f "${DUMP_DIR}/globals.sql" ]; then
    echo "Error: SKIP_DUMP=1 set, but ${DUMP_DIR}/globals.sql does not exist." >&2
    exit 1
  fi
  for db in ${PG_DATABASES}; do
    if [ ! -d "${DUMP_DIR}/${db}" ]; then
      echo "Error: SKIP_DUMP=1 set, but ${DUMP_DIR}/${db} does not exist." >&2
      exit 1
    fi
  done
  echo "SKIP_DUMP=1: reusing existing dump at ${DUMP_DIR}"
elif [ -d "${DUMP_DIR}" ] && [ -n "$(ls -A "${DUMP_DIR}" 2>/dev/null)" ]; then
  if [ "${FORCE}" != "1" ]; then
    echo "Error: ${DUMP_DIR} already exists and is non-empty. Set FORCE=1 to overwrite, or SKIP_DUMP=1 to reuse it." >&2
    exit 1
  fi
  rm -rf "${DUMP_DIR}"
fi

echo ""
echo "Pulling ${TARGET_IMAGE}..."
docker pull "${TARGET_IMAGE}"

if [ "${SKIP_DUMP}" != "1" ]; then
  echo "Checking current Postgres on 127.0.0.1:5432..."
  docker run --rm --net=host "${TARGET_IMAGE}" \
    pg_isready -h 127.0.0.1 -p 5432 -U "${PG_USER}"
  OLD_VERSION="$(docker run --rm --net=host -e "PGPASSWORD=${PG_PASSWORD}" "${TARGET_IMAGE}" \
    psql -h 127.0.0.1 -p 5432 -U "${PG_USER}" -tAc "SELECT version()")"
  echo "Current Postgres: ${OLD_VERSION}"
fi

if [ "${STOP_BACKEND}" = "1" ]; then
  echo ""
  echo "=== Stopping backend.service to quiesce writes ==="
  systemctl stop backend.service 2>/dev/null || true
fi

if [ "${SKIP_DUMP}" != "1" ]; then
  echo ""
  echo "=== Dumping globals and databases using ${TARGET_IMAGE} client tools ==="
  mkdir -p "${DUMP_DIR}"

  docker run --rm --net=host \
    -e "PGPASSWORD=${PG_PASSWORD}" \
    -v "${DUMP_DIR}:/dump" \
    "${TARGET_IMAGE}" \
    pg_dumpall -h 127.0.0.1 -p 5432 -U "${PG_USER}" --globals-only -f /dump/globals.sql

  for db in ${PG_DATABASES}; do
    echo "Dumping database '${db}' with ${JOBS} parallel job(s)..."
    docker run --rm --net=host \
      -e "PGPASSWORD=${PG_PASSWORD}" \
      -v "${DUMP_DIR}:/dump" \
      "${TARGET_IMAGE}" \
      pg_dump -h 127.0.0.1 -p 5432 -U "${PG_USER}" -Fd -j "${JOBS}" -f "/dump/${db}" "${db}"
  done

  echo "Dump size:"
  du -sh "${DUMP_DIR}"
fi

echo ""
echo "=== Stopping old Postgres container ==="
systemctl stop postgres.service 2>/dev/null || docker stop postgres 2>/dev/null || true
docker wait postgres >/dev/null 2>&1 || true

echo ""
echo "=== Initializing ${TARGET_IMAGE} at ${NEW_PGDATA} (temp port ${NEW_PORT}) ==="
mkdir -p "${NEW_PGDATA}"
cleanup_temp_container

docker run -d \
  --name postgres-upgrade \
  --net=host \
  -e "PGDATA=${NEW_PGDATA}" \
  -e "POSTGRES_PASSWORD=${PG_PASSWORD}" \
  -e "POSTGRES_HOST_AUTH_METHOD=trust" \
  -e "PGPASSWORD=${PG_PASSWORD}" \
  -v "${NEW_DATA_ROOT}:${NEW_DATA_ROOT}" \
  -v "${DUMP_DIR}:/dump:ro" \
  "${TARGET_IMAGE}" \
  -p "${NEW_PORT}" \
  -c max_wal_size=4GB \
  -c checkpoint_timeout=30min \
  -c maintenance_work_mem=2GB \
  -c max_parallel_maintenance_workers=4 \
  -c synchronous_commit=off >/dev/null

echo "Waiting for ${TARGET_IMAGE} to finish initdb and accept connections..."
for i in $(seq 1 60); do
  if docker exec postgres-upgrade pg_isready -h 127.0.0.1 -p "${NEW_PORT}" -U "${PG_USER}" >/dev/null 2>&1; then
    break
  fi
  if [ "$i" -eq 60 ]; then
    echo "Error: postgres-upgrade did not become ready in time" >&2
    docker logs --tail 50 postgres-upgrade >&2 || true
    exit 1
  fi
  sleep 2
done

echo ""
echo "=== Restoring globals and databases ==="
# Note: 'role "postgres" already exists' is expected here; other statements proceed.
docker exec postgres-upgrade \
  psql -h 127.0.0.1 -p "${NEW_PORT}" -U "${PG_USER}" -f /dump/globals.sql || true

for db in ${PG_DATABASES}; do
  echo "Creating and restoring database '${db}' with ${JOBS} parallel job(s)..."
  docker exec postgres-upgrade \
    createdb -h 127.0.0.1 -p "${NEW_PORT}" -U "${PG_USER}" "${db}"
  docker exec postgres-upgrade bash -c \
    "pg_restore -l '/dump/${db}' | grep -v -E 'pg_repack|SCHEMA - repack' > '/tmp/toc_${db}.list'"
  docker exec postgres-upgrade \
    pg_restore -h 127.0.0.1 -p "${NEW_PORT}" -U "${PG_USER}" -d "${db}" -j "${JOBS}" -L "/tmp/toc_${db}.list" "/dump/${db}"
  echo "Running ANALYZE on '${db}'..."
  docker exec postgres-upgrade \
    vacuumdb -h 127.0.0.1 -p "${NEW_PORT}" -U "${PG_USER}" --analyze-in-stages -j "${JOBS}" "${db}"
done

echo "Stopping temporary postgres-upgrade container cleanly..."
docker stop postgres-upgrade >/dev/null
docker rm postgres-upgrade >/dev/null

if [ "${UPDATE_SYSTEMD}" = "1" ]; then
  echo ""
  echo "=== Updating /etc/systemd/system/postgres.service ==="
  UNIT_FILE=/etc/systemd/system/postgres.service
  if [ -f "${UNIT_FILE}" ] && [ ! -f "${UNIT_FILE}.pre-pg${TARGET_VERSION}.bak" ]; then
    cp "${UNIT_FILE}" "${UNIT_FILE}.pre-pg${TARGET_VERSION}.bak"
  fi

  cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=postgres container
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target
RequiresMountsFor=${NEW_DATA_ROOT}

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=0
ExecStart=/usr/bin/docker run --rm --name postgres --log-opt max-size=1g --net=host -e PGDATA=${NEW_PGDATA} -e POSTGRES_HOST_AUTH_METHOD=trust -v ${NEW_DATA_ROOT}:${NEW_DATA_ROOT} ${TARGET_IMAGE}
ExecStop=/usr/bin/docker stop postgres
EOF

  systemctl daemon-reload
  systemctl start postgres.service

  echo "Waiting for upgraded postgres.service on port 5432..."
  for i in $(seq 1 30); do
    if docker exec postgres pg_isready -h 127.0.0.1 -p 5432 -U "${PG_USER}" >/dev/null 2>&1; then
      break
    fi
    sleep 2
  done

  NEW_VERSION="$(docker exec -e "PGPASSWORD=${PG_PASSWORD}" postgres psql -U "${PG_USER}" -tAc "SELECT version()")"
  echo "Upgraded Postgres: ${NEW_VERSION}"

  if [ "${STOP_BACKEND}" = "1" ]; then
    echo "Starting backend.service..."
    systemctl start backend.service
  fi
fi

echo ""
echo "=== Upgrade complete ==="
echo "Old PG 9.5 data was preserved at: ${OLD_DATA_ROOT}/pgdata"
echo "Dump files were preserved at:     ${DUMP_DIR}"
echo ""
echo "Once you have verified the app works, reclaim disk space with:"
echo "  sudo rm -rf '${DUMP_DIR}' '${OLD_DATA_ROOT}/pgdata'"
echo ""
echo "To roll back to PG 9.5:"
echo "  sudo systemctl stop backend.service postgres.service"
echo "  sudo cp /etc/systemd/system/postgres.service.pre-pg${TARGET_VERSION}.bak /etc/systemd/system/postgres.service"
echo "  sudo systemctl daemon-reload && sudo systemctl start postgres.service backend.service"
