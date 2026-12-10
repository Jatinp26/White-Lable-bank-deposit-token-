#!/usr/bin/env bash
# Smart-contract-upgrade (SCU) check of the freshly built registry DAR
# against a previously released one:
#   scripts/upgrade-check.sh path/to/deposit-token-1.0.0.dar
# Run it before uploading a new version: the participant rejects a DAR that
# is not a valid upgrade of the package name's earlier versions.
source "$(dirname "$0")/common.sh"
require_dpm
OLD="${1:-}"; [ -f "$OLD" ] || die "usage: $0 <previous-release.dar>"
[ -f "$REGISTRY_DAR" ] || "$ROOT/scripts/build.sh"
log "upgrade-check $(basename "$OLD") -> $(basename "$REGISTRY_DAR")"
dpm upgrade-check --both "$OLD" "$REGISTRY_DAR" 2>&1 \
  | grep -E " ERROR |failed\.|lineage of package-name $(sed -n 's/^name: *//p' "$ROOT/deposit-token/daml.yaml") succeeded" || true
# re-run quietly for the exit status (grep above swallows it)
dpm upgrade-check --both "$OLD" "$REGISTRY_DAR" >/dev/null 2>&1 || die "upgrade check failed"
log "upgrade check passed"
