#!/usr/bin/env bash
# Run the Daml Script test suite (in-memory IDE ledger). Extra args go to
# `dpm test`, e.g.  scripts/test.sh --files daml/DepositToken/Test/Dvp.daml
source "$(dirname "$0")/common.sh"
require_dpm
cd "$ROOT/deposit-token-tests"
log "dpm test $*"
out="$(mktemp)"; trap 'rm -f "$out"' EXIT
dpm test "$@" 2>&1 | grep -v "Picked up" | tee "$out" | grep -E ": (ok|failed)|rror" || true
passed=$(grep -c ": ok," "$out" || true)
failed=$(grep -c ": failed" "$out" || true)
log "passed: $passed  failed: $failed"
[ "$failed" -eq 0 ] && [ "$passed" -gt 0 ]
