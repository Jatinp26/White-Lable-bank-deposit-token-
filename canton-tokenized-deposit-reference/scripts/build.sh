#!/usr/bin/env bash
# Build every package in dependency order (see multi-package.yaml).
source "$(dirname "$0")/common.sh"
require_dpm
cd "$ROOT"
log "dpm build --all"
dpm build --all
log "artifacts:"
ls -1 "$REGISTRY_DAR" "$DVP_DAR" "$TESTS_DAR"
