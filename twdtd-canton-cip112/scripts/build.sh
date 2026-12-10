#!/usr/bin/env bash
# Build every package (vendored Token Standard APIs first) and run the
# Daml Script test suite. Requires dpm on PATH (Daml SDK 3.5.2).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.dpm/bin:$PATH"
dpm build --all
(cd twdtd-tests && dpm test)
