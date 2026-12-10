#!/usr/bin/env bash
# Install the Daml SDK (dpm) at the version this project pins.
source "$(dirname "$0")/common.sh"
if command -v dpm >/dev/null 2>&1 && dpm version 2>/dev/null | grep -q "$SDK_VERSION"; then
  log "dpm with SDK $SDK_VERSION already installed"; exit 0
fi
log "installing Daml SDK $SDK_VERSION into ~/.dpm"
curl -fsSL https://get.digitalasset.com/install/install.sh | sh -s "$SDK_VERSION"
log "add to your shell profile:  export PATH=\"\$HOME/.dpm/bin:\$PATH\""
