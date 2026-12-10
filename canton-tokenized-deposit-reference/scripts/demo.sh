#!/usr/bin/env bash
# Upload the DARs to a running ledger and run the end-to-end demo script
# (DepositToken.Demo:demo). Start the ledger first with scripts/sandbox.sh.
source "$(dirname "$0")/common.sh"
require_dpm
[ -f "$TESTS_DAR" ] || "$ROOT/scripts/build.sh"
log "running demo against $LEDGER_HOST:$LEDGER_PORT"
dpm script \
  --dar "$TESTS_DAR" \
  --script-name DepositToken.Demo:demo \
  --ledger-host "$LEDGER_HOST" --ledger-port "$LEDGER_PORT" \
  --upload-dar true 2>&1 | grep -vE "Picked up|TcpMetrics|Epoll|CoordinatedShutdown"
