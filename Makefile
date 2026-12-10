SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.ONESHELL:
.DELETE_ON_ERROR:
MAKEFLAGS += --warn-undefined-variables
MAKEFLAGS += --no-builtin-rules
.DEFAULT_GOAL := help

HEALTH_URL ?= http://127.0.0.1:8710/health

.PHONY: help all ci build lint test deploy

help: ## List all available targets
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_.:-]+:.*## / {printf "  %-18s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

all: build lint test ## Build userscript and run full read-only checks and tests

ci: all ## CI pipeline entry point (aligned with local all)

build: ## Bundle Tampermonkey userscript into dist/gemini-watch.user.js
	node scripts/build-userscript.mjs

lint: ## Syntax check all JS/shell files and run oxlint if installed
	node scripts/lint.mjs

test: build ## Run Node test suite (builds userscript first)
	node --test test/*.test.mjs

deploy: build ## Run install.sh and verify local /health endpoint
	./install.sh
	@curl -fsS "$(HEALTH_URL)" >/dev/null
	@echo "deploy verified: $(HEALTH_URL)"
