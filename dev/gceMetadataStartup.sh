#!/bin/bash
# GCE bootstrap: fetch a script stored in instance (or project) metadata and run it.
#
# Set THIS file as the VM's `startup-script`. Store the script you actually want to
# run under a separate metadata key (default: `startup-payload`).
#
# Override the key per VM by setting a metadata attribute `payload-key`,
# or by exporting PAYLOAD_KEY before running this script.
#
# Runs as root on every boot (GCE startup scripts are not once-only).
set -uo pipefail

METADATA_URL="${METADATA_URL:-http://metadata.google.internal/computeMetadata/v1}"
LOG_FILE="${LOG_FILE:-/var/log/metadata-startup.log}"
RUN_DIR="${RUN_DIR:-/var/lib/metadata-startup}"

exec > >(tee -a "$LOG_FILE") 2>&1
log() { echo "[$(date -u +%FT%TZ)] $*"; }

# GET a metadata path. Writes the body to $2 and prints the HTTP status code.
md_get() {
  curl -sS --max-time 10 --retry 5 --retry-delay 2 --retry-connrefused \
    -H "Metadata-Flavor: Google" \
    -o "$2" -w '%{http_code}' "${METADATA_URL}/$1"
}

mkdir -p "$RUN_DIR"
chmod +x "$RUN_DIR"
TMP_KEY="$(mktemp -p "$RUN_DIR")"
PAYLOAD="${RUN_DIR}/payload.sh"
trap 'rm -f "$TMP_KEY" "${PAYLOAD}.tmp"' EXIT

# Resolve which metadata key holds the script
KEY="${PAYLOAD_KEY:-}"
if [ -z "$KEY" ]; then
  code="$(md_get "instance/attributes/payload-key" "$TMP_KEY")" || code=000
  if [ "$code" = "200" ]; then KEY="$(cat "$TMP_KEY")"; else KEY="startup-payload"; fi
fi
log "Fetching script from metadata key '${KEY}'"

# Instance metadata first, then fall back to project-wide metadata
code="$(md_get "instance/attributes/${KEY}" "${PAYLOAD}.tmp")" || code=000
if [ "$code" = "404" ]; then
  code="$(md_get "project/attributes/${KEY}" "${PAYLOAD}.tmp")" || code=000
fi

case "$code" in
  200) ;;
  404) log "No metadata key '${KEY}' found on instance or project. Nothing to run."; exit 0 ;;
  *)   log "ERROR: metadata server returned HTTP ${code} (000 = unreachable)"; exit 1 ;;
esac

if [ ! -s "${PAYLOAD}.tmp" ]; then
  log "Metadata key '${KEY}' is empty. Nothing to run."
  exit 0
fi

mv "${PAYLOAD}.tmp" "$PAYLOAD"
chmod +x "$PAYLOAD"

sudo bash "$PAYLOAD"

rc=$?
log "Script exited with code ${rc}"
exit "$rc"