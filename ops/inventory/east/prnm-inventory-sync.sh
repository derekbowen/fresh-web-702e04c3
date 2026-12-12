#!/usr/bin/env bash
# PRNM inventory sync (docs/INVENTORY-SYNC.md). Invoked only by cron via flock: prnm-inventory-sync.cron.
# Runs the bundled engine (ops/inventory/dist/run.mjs, built by `npm run inventory:build`) with the app's
# env file, the same way ops/host-lifecycle runs on EAST. Reads only the inventory_* tables it owns; never
# touches synced_listings, the existing Sharetribe mirror.
#
#   prnm-inventory-sync.sh full|incremental
#
# Settings come from the env file (INVENTORY_PROVIDER, SUNOBLACK_FEED_URL, INVENTORY_SYNC_ENABLED, ...; see
# src/server/inventory/settings.ts). Without INVENTORY_SYNC_ENABLED=1 every run is a dry run.
set -uo pipefail

MODE=${1:-incremental}
APP_DIR=${PRNM_APP_DIR:-/home/ubuntu/fresh-web}
ENV_FILE=${PRNM_ENV_FILE:-$APP_DIR/.env}
STOP_FILE=${PRNM_INVENTORY_STOP_FILE:-/home/ubuntu/locks/INVENTORY_SYNC_STOP}
NODE_BIN=${NODE_BIN:-node}
TS() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

case "$MODE" in full|incremental) ;; *) echo "$(TS) FAIL: mode must be full or incremental, not $MODE"; exit 1 ;; esac

# Kill switch: `touch` the stop file to halt the schedule without editing cron.
if [ -f "$STOP_FILE" ]; then
  echo "$(TS) skip: STOP file present"
  exit 0
fi
if [ ! -f "$APP_DIR/ops/inventory/dist/run.mjs" ]; then
  echo "$(TS) FAIL: $APP_DIR/ops/inventory/dist/run.mjs missing (npm run inventory:build)"
  exit 1
fi

cd "$APP_DIR" || exit 1
# The runner prints its progress on stderr (dropped with --quiet) and the run record as JSON on its last
# stdout line. No secret is ever printed: the env file is read by node itself.
OUT=$("$NODE_BIN" --env-file="$ENV_FILE" ops/inventory/dist/run.mjs --mode="$MODE" --quiet 2>&1)
CODE=$?
LAST=$(printf '%s\n' "$OUT" | tail -n 1)
case "$CODE" in
  0) echo "$(TS) ok $MODE $LAST" ;;
  2) echo "$(TS) skip $MODE (another run holds the lock) $LAST" ;;
  *) echo "$(TS) FAIL $MODE exit=$CODE $LAST"; exit 1 ;;
esac
