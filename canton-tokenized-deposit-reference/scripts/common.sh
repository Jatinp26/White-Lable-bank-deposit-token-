# Shared settings for the scripts in this folder. Source it; do not run it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SDK_VERSION="${SDK_VERSION:-3.5.2}"
LEDGER_HOST="${LEDGER_HOST:-localhost}"
LEDGER_PORT="${LEDGER_PORT:-6865}"
export PATH="$HOME/.dpm/bin:$PATH"

# Path of the DAR a package directory builds, from its daml.yaml name/version.
dar_of() {
  local dir="$ROOT/$1" name version
  name="$(sed -n 's/^name: *//p' "$dir/daml.yaml")"
  version="$(sed -n 's/^version: *//p' "$dir/daml.yaml")"
  echo "$dir/.daml/dist/$name-$version.dar"
}
REGISTRY_DAR="$(dar_of deposit-token)"
DVP_DAR="$(dar_of dvp-settlement)"
TESTS_DAR="$(dar_of deposit-token-tests)"

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

require_dpm() {
  command -v dpm >/dev/null 2>&1 || die "dpm not found. Run scripts/install-sdk.sh first."
}
