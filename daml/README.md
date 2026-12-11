# daml/

TWD-TD on the Canton Token Standard V2 (CIP-0056 / CIP-0112). Design, flows and operations: [docs/CANTON-TOKEN-STANDARD.md](../docs/CANTON-TOKEN-STANDARD.md).

```bash
dpm build --all                 # vendored Token Standard APIs, registry, DvP, tests (multi-package.yaml)
(cd twdtd-tests && dpm test)    # Daml Script tests
../canton-localnet/run.sh       # LocalNet with parties, users, instrument and accounts
```

| Package | Upload to |
|---|---|
| `twdtd-deposit-token` | bank and risk-control participants |
| `twdtd-dvp` | the DvP executor's participant |
| `twdtd-tests` | LocalNet / dev only |
