#!/usr/bin/env bash
# Usage: scripts/upgrade-check.sh <previous-release.dar>
# SCU check of the freshly built registry DAR; participants reject DARs that are not valid upgrades.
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
