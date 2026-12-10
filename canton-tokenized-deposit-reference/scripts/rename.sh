#!/usr/bin/env bash
# Make this reference your own project in one step.
#
#   scripts/rename.sh --org acme --key-prefix registry.acme.com/
#
#   --org         prefix for the Daml package names:
#                   deposit-token        -> acme-deposit-token
#                   dvp-settlement       -> acme-dvp-settlement
#                   deposit-token-tests  -> acme-deposit-token-tests
#                 Package names must be unique on a Canton network: smart
#                 contract upgrades (SCU) treat equal names as versions of
#                 one package.
#   --key-prefix  namespace of every choice-context / metadata key the
#                 registry uses (DepositToken.Types.keyPrefix). Use a DNS name
#                 you control, ending in "/".
#
# Directory and module names are left alone so the docs keep matching.
# Run it once, on a clean checkout, then `make build test`.
source "$(dirname "$0")/common.sh"

ORG="" PREFIX=""
while [ $# -gt 0 ]; do
  case "$1" in
    --org) ORG="$2"; shift 2 ;;
    --key-prefix) PREFIX="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -n "$ORG" ] || [ -n "$PREFIX" ] || die "nothing to do: pass --org and/or --key-prefix"
cd "$ROOT"

if [ -n "$ORG" ]; then
  [[ "$ORG" =~ ^[a-z][a-z0-9-]*$ ]] || die "--org must be lowercase letters, digits and dashes"
  grep -q "^name: deposit-token$" deposit-token/daml.yaml || die "package names already changed"
  log "package names: $ORG-*"
  for pkg in deposit-token dvp-settlement deposit-token-tests; do
    sed -i.bak "s|^name: $pkg\$|name: $ORG-$pkg|" "$pkg/daml.yaml"
  done
  # data-dependency paths to the built DARs
  for f in dvp-settlement/daml.yaml deposit-token-tests/daml.yaml; do
    sed -i.bak \
      -e "s|/\.daml/dist/deposit-token-\([0-9.]*\)\.dar|/.daml/dist/$ORG-deposit-token-\1.dar|" \
      -e "s|/\.daml/dist/dvp-settlement-\([0-9.]*\)\.dar|/.daml/dist/$ORG-dvp-settlement-\1.dar|" \
      "$f"
  done
fi

if [ -n "$PREFIX" ]; then
  [[ "$PREFIX" == */ ]] || die "--key-prefix must end with /"
  log "context/metadata key prefix: $PREFIX"
  sed -i.bak "s|^keyPrefix = \".*\"|keyPrefix = \"$PREFIX\"|" deposit-token/daml/DepositToken/Types.daml
fi

find . -name '*.bak' -not -path './vendor/*' -delete
log "done. Next: scripts/clean.sh && scripts/build.sh && scripts/test.sh"
