#!/usr/bin/env bash
# Remove all build output (.daml/ folders) and sandbox logs.
source "$(dirname "$0")/common.sh"
cd "$ROOT"
find . -type d -name .daml -prune -exec rm -rf {} +
rm -rf log
log "clean"
