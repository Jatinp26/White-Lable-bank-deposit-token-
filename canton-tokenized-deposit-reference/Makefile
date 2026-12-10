# Convenience targets. Each one is a thin wrapper over scripts/*.sh, so the
# scripts stay usable on their own (CI, Windows/WSL, other build tools).

.PHONY: help install build test demo sandbox clean vendor rename upgrade-check all

help:          ## list targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

install:       ## install the pinned Daml SDK (dpm)
	scripts/install-sdk.sh

build:         ## build all packages (vendored APIs, registry, DvP, tests)
	scripts/build.sh

test:          ## run the Daml Script test suite
	scripts/test.sh

all: build test ## build + test (what CI runs)

sandbox:       ## start a local Canton sandbox (foreground, port 6865)
	scripts/sandbox.sh

demo:          ## run the end-to-end demo against the sandbox
	scripts/demo.sh

upgrade-check: ## SCU check vs a released DAR: make upgrade-check OLD=old.dar
	scripts/upgrade-check.sh $(OLD)

vendor:        ## refresh vendored Token Standard APIs: make vendor REF=<splice tag>
	scripts/vendor-splice-apis.sh $(or $(REF),main)

rename:        ## make it yours: make rename ORG=acme PREFIX=registry.acme.com/
	scripts/rename.sh $(if $(ORG),--org $(ORG)) $(if $(PREFIX),--key-prefix $(PREFIX))

clean:         ## remove build output
	scripts/clean.sh
