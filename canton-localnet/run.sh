#!/usr/bin/env bash
# Starts a local Canton, uploads the TWD-TD DARs, sets up parties, the two Ledger API users
# (relayer, risk control), the instrument and the wallet accounts, and prints the console env.
#   CANTON_HOME=<Canton 3.x release> ./run.sh   private "deposits" synchronizer (canton.conf)
#   ./run.sh                                     dpm sandbox, same ports
# Prerequisites: dpm (Daml SDK 3.5.x), Java 17+.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.dpm/bin:$PATH"
LEDGER_PORT=5011
JSON_PORT=7575
TESTS_DAR=../daml/twdtd-tests/.daml/dist/twdtd-tests-1.0.0.dar

echo "==> Building DARs (daml/multi-package.yaml)"
(cd ../daml && dpm build --all)

mkdir -p log
rm -f parties.json ready
if [ -n "${CANTON_HOME:-}" ]; then
  echo "==> Starting Canton (log: log/canton.log)"
  "$CANTON_HOME/bin/canton" daemon -c canton.conf --bootstrap bootstrap.canton --log-file-name log/canton.log > log/canton.out 2>&1 &
else
  echo "==> Starting dpm sandbox (log: log/sandbox.log)"
  dpm sandbox --ledger-api-port "$LEDGER_PORT" --json-api-port "$JSON_PORT" --canton-port-file ready > log/sandbox.log 2>&1 &
fi
PID=$!
trap 'echo "Canton still running as PID $PID (kill $PID to stop)"' EXIT

for _ in $(seq 1 150); do [ -f ready ] && break; sleep 2; done
[ -f ready ] || { echo "Canton did not become ready; see log/"; exit 1; }

echo "==> Parties, users, TWD-TD instrument and wallet accounts (TwdTd.LocalNet:init)"
dpm script --dar "$TESTS_DAR" --script-name TwdTd.LocalNet:init \
  --ledger-host localhost --ledger-port "$LEDGER_PORT" --upload-dar true \
  --input-file localnet-input.json --output-file parties.json

cat <<OUT

LocalNet is up. JSON Ledger API: http://localhost:$JSON_PORT (no auth on LocalNet)

Start the console with the Canton path live:
  CANTON_MODE=live \\
  CANTON_LEDGER_URL=http://localhost:$JSON_PORT \\
  CANTON_PARTIES_FILE=$(pwd)/parties.json \\
  npm start

End-to-end test against it:
  CANTON_LIVE_URL=http://localhost:$JSON_PORT CANTON_PARTIES_FILE=$(pwd)/parties.json npx vitest run test/cantonLive.test.ts
OUT
