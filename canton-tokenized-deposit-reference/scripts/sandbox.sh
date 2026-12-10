#!/usr/bin/env bash
# Start a single-process Canton sandbox (participant + synchronizer) in the
# foreground. Ledger API (gRPC) on $LEDGER_PORT, JSON API on 6864.
source "$(dirname "$0")/common.sh"
require_dpm
log "starting Canton sandbox (Ctrl-C to stop)"
exec dpm sandbox
