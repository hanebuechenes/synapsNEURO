#!/usr/bin/env bash
set -euo pipefail

ARCHIVE_DIR="${ARCHIVE_DIR:-/opt/synapsNEURO/storage/archive}"
COMPRESS_DAYS="${COMPRESS_DAYS:-7}"
DELETE_DAYS="${DELETE_DAYS:-30}"
DRY_RUN=0

if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
fi

if [[ ! -d "$ARCHIVE_DIR" ]]; then
  echo "archive dir missing: $ARCHIVE_DIR"
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] compress > ${COMPRESS_DAYS}d:"
  find "$ARCHIVE_DIR" -maxdepth 1 -type f -name 'telemetry_outbox.drain.*.jsonl' -mtime "+${COMPRESS_DAYS}" -print
  echo "[dry-run] delete > ${DELETE_DAYS}d:"
  find "$ARCHIVE_DIR" -maxdepth 1 -type f -name 'telemetry_outbox.drain.*.jsonl.gz' -mtime "+${DELETE_DAYS}" -print
  exit 0
fi

find "$ARCHIVE_DIR" -maxdepth 1 -type f -name 'telemetry_outbox.drain.*.jsonl' -mtime "+${COMPRESS_DAYS}" -exec gzip -f {} +
find "$ARCHIVE_DIR" -maxdepth 1 -type f -name 'telemetry_outbox.drain.*.jsonl.gz' -mtime "+${DELETE_DAYS}" -delete
