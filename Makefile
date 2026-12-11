SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.ONESHELL:
.DELETE_ON_ERROR:
MAKEFLAGS += --warn-undefined-variables
MAKEFLAGS += --no-builtin-rules
.DEFAULT_GOAL := help

HEALTH_URL ?= http://127.0.0.1:8710/health

.PHONY: help all ci build lint test clean deploy deploy-dry-run deploy-migrate

help: ## List all available targets
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_.:-]+:.*## / {printf "  %-18s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

all: lint test build deploy ## Run checks, tests, build, and deploy local service

ci: lint test build ## CI pipeline entry point (read-only checks, tests, and build)

build: ## Bundle Tampermonkey userscript into dist/gemini-watch.user.js
	node scripts/build-userscript.mjs

lint: ## Syntax check all JS/shell files and run oxlint if installed
	node scripts/lint.mjs

test: build ## Run Node test suite (builds userscript first)
	node --test test/relay.test.mjs test/gemini-watch.test.mjs

clean: ## Remove generated build artifacts
	node -e "import('node:fs').then(fs => fs.rmSync('dist', { recursive: true, force: true }))"

deploy: build ## Deploy local background service (systemd/launchd/Task Scheduler) and verify /health
	node scripts/install.mjs --no-build

deploy-dry-run: ## Preview service installation actions without making changes
	node scripts/install.mjs --dry-run

deploy-migrate: build ## Stop legacy chatgpt-watch-relay (Linux), deploy, and verify /health
	node scripts/install.mjs --no-build --migrate
