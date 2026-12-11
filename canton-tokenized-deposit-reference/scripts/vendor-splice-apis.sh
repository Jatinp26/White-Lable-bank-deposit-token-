#!/usr/bin/env bash
# Usage: scripts/vendor-splice-apis.sh [splice git ref, default main]. Pin the release your network runs.
# Only local change: data-dependencies point at "<pkg>-<version>.dar" instead of upstream's "-current.dar".
source "$(dirname "$0")/common.sh"
REF="${1:-main}"
BASE="https://raw.githubusercontent.com/hyperledger-labs/splice/$REF"
DEST="$ROOT/vendor/splice-token-standard"

PACKAGES=(
  "splice-api-token-metadata-v1:Splice/Api/Token/MetadataV1.daml"
  "splice-api-token-holding-v2:Splice/Api/Token/HoldingV2.daml"
  "splice-api-token-transfer-instruction-v2:Splice/Api/Token/TransferInstructionV2.daml"
  "splice-api-token-allocation-v2:Splice/Api/Token/AllocationV2.daml"
  "splice-api-token-allocation-instruction-v2:Splice/Api/Token/AllocationInstructionV2.daml"
  "splice-api-token-allocation-request-v2:Splice/Api/Token/AllocationRequestV2.daml"
)

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
log "fetching Token Standard APIs from splice@$REF"
curl -fsSL "$BASE/LICENSE" -o "$tmp/LICENSE"
for entry in "${PACKAGES[@]}"; do
  pkg="${entry%%:*}"; mod="${entry#*:}"
  mkdir -p "$tmp/$pkg/daml/$(dirname "$mod")"
  curl -fsSL "$BASE/token-standard/$pkg/daml.yaml" -o "$tmp/$pkg/daml.yaml"
  curl -fsSL "$BASE/token-standard/$pkg/daml/$mod" -o "$tmp/$pkg/daml/$mod"
  version="$(sed -n 's/^version: *//p' "$tmp/$pkg/daml.yaml")"
  for dep in $(grep -o 'splice-api-token-[a-z0-9-]*-current\.dar' "$tmp/$pkg/daml.yaml" | sort -u); do
    depname="${dep%-current.dar}"
    depver="$(curl -fsSL "$BASE/token-standard/$depname/daml.yaml" | sed -n 's/^version: *//p')"
    sed -i.bak "s|$depname-current\.dar|$depname-$depver.dar|" "$tmp/$pkg/daml.yaml"
  done
  rm -f "$tmp/$pkg/daml.yaml.bak"
  log "  $pkg $version"
done
for entry in "${PACKAGES[@]}"; do rm -rf "$DEST/${entry%%:*}"; done
mkdir -p "$DEST"
cp -R "$tmp"/. "$DEST"/
log "vendored into $DEST. Check that sdk-version in vendor daml.yaml files matches $SDK_VERSION, then run scripts/build.sh"
