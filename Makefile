SHELL := /bin/bash
.DEFAULT_GOAL := help

IMAGE ?= planrs
TAG ?= local
IMAGE_REF := $(IMAGE):$(TAG)
COMPOSE ?= docker compose
DOCKER_BUILDKIT ?= $(shell docker version --format '{{json .Server}}' 2>/dev/null \
	| grep -q 'Podman Engine' && echo 0 || echo 1)
ifeq ($(origin CARGO_TARGET_DIR),undefined)
WORKTREE_TARGET := $(shell bash scripts/worktree-target.sh --print)
ifneq ($(WORKTREE_TARGET),)
export CARGO_TARGET_DIR := $(WORKTREE_TARGET)
endif
endif
ifeq ($(origin RUSTC_WRAPPER),undefined)
SCCACHE := $(shell command -v sccache)
ifneq ($(SCCACHE),)
export RUSTC_WRAPPER := $(SCCACHE)
ifeq ($(origin SCCACHE_DIR),undefined)
SCCACHE_AUTO_DIR := $(shell bash scripts/worktree-target.sh --sccache-dir)
ifneq ($(SCCACHE_AUTO_DIR),)
export SCCACHE_DIR := $(SCCACHE_AUTO_DIR)
endif
endif
ifeq ($(origin SCCACHE_SERVER_UDS),undefined)
ifeq ($(origin SCCACHE_SERVER_PORT),undefined)
SCCACHE_AUTO_UDS := $(shell bash scripts/worktree-target.sh --sccache-uds)
ifneq ($(SCCACHE_AUTO_UDS),)
export SCCACHE_SERVER_UDS := $(SCCACHE_AUTO_UDS)
endif
endif
endif
ifeq ($(origin SCCACHE_CACHE_SIZE),undefined)
export SCCACHE_CACHE_SIZE := 25G
endif
ifeq ($(origin CARGO_INCREMENTAL),undefined)
export CARGO_INCREMENTAL := 0
endif
endif
endif

.PHONY: help image image-push up up-build down reset logs ps \
	fixtures-check no-comments install-test script-test test fix fmt-check clippy clippy-native clippy-wasm machete web-install web-check web-lint web-deadcode web-test web-build \
	web-browser-test web-storybook web-cache wire wire-check \
	static-rust static-web static check-rust check-web check check-affected check-cached check-cache-status verify \
	merge-land merge-status cache-prune cache-gc \
	preview preview-down preview-session plugins plugins-publish themes

help: ## Show this help
	@awk 'BEGIN {FS = ":.*##"; printf "Usage: make <target>\n\n"} \
		/^[a-zA-Z0-9_-]+:.*##/ {printf "  %-16s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

image: ## Build the server container image
	DOCKER_BUILDKIT=$(DOCKER_BUILDKIT) docker build --tag $(IMAGE_REF) .

image-push: image ## Build and push the container image
	docker push $(IMAGE_REF)

up: ## Start the compose stack with the built image
	PLANRS_IMAGE=$(IMAGE_REF) $(COMPOSE) up -d

up-build: image ## Build the image and start the stack
	PLANRS_IMAGE=$(IMAGE_REF) $(COMPOSE) up -d

down: ## Stop the compose stack
	$(COMPOSE) down

reset: ## Stop the stack and delete the Postgres volume
	$(COMPOSE) down -v

logs: ## Follow the application logs
	$(COMPOSE) logs -f app

ps: ## Show the compose stack status
	$(COMPOSE) ps

fixtures-check: ## Validate rich-text and expression fixtures
	bash scripts/check-fixtures.sh

no-comments: ## Reject comments in all code files
	python3 scripts/check-no-comments.py

install-test: ## Test the self-host installer against a fake Docker (INSTALL_SHELL=dash to pick the shell)
	bash scripts/install.test.sh

script-test: ## Test worktree target isolation, check cache, merge queue, agent guard, comment checker, fixtures, preview env, and telemetry scripts
	@set -euo pipefail; \
	bash scripts/web-install.sh; \
	tmp=$$(mktemp -d "$${TMPDIR:-/tmp}/planrs-script-test.XXXXXX"); \
	trap 'rm -rf -- "$$tmp"' EXIT; \
	scripts=( \
		scripts/worktree-target.test.sh \
		scripts/check-cache.test.sh \
		scripts/check-no-comments.test.sh \
		scripts/check-fixtures.test.sh \
		scripts/merge-queue.test.sh \
		scripts/agent-guard-main.test.sh \
		scripts/agent-env.test.sh \
		scripts/agent-otel.test.sh \
	); \
	pids=(); logs=(); \
	for i in "$${!scripts[@]}"; do \
		log="$$tmp/$$i.log"; logs+=("$$log"); \
		bash "$${scripts[$$i]}" >"$$log" 2>&1 & \
		pids+=("$$!"); \
	done; \
	fail=0; \
	for i in "$${!pids[@]}"; do \
		rc=0; wait "$${pids[$$i]}" || rc=$$?; \
		if ((rc != 0)); then \
			fail=$$rc; \
			printf '\n=== FAILED: %s (exit=%d) ===\n' "$${scripts[$$i]}" "$$rc" >&2; \
			cat "$${logs[$$i]}" >&2; \
		else \
			cat "$${logs[$$i]}"; \
		fi; \
	done; \
	exit "$$fail"

test: ## Run the Rust test suite in parallel (set PLANRS_TEST_DATABASE_URL for Postgres, PLANRS_TEST_SERIAL=1 for cargo test)
	bash scripts/cargo-test-parallel.sh

fix: ## Auto-format Rust and auto-fix Biome lint on changed web files
	cargo fmt --all
	@mapfile -t files < <( { git diff --name-only main...HEAD 2>/dev/null; git diff --name-only; git diff --cached --name-only; git ls-files --others --exclude-standard; } | sed -n 's|^web/||p' | sort -u ); \
	existing=(); for f in "$${files[@]}"; do [[ -f "web/$$f" ]] && existing+=("$$f"); done; \
	if (( $${#existing[@]} )); then (cd web && ./node_modules/.bin/biome lint --write --no-errors-on-unmatched "$${existing[@]}"); fi

fmt-check: ## Check Rust formatting
	cargo fmt --all --check
WASM_CRATES := authz planrs-api planrs-auth planrs-automation planrs-crdt planrs-local-graphql planrs-richtext planrs-wasm
WASM_CLIPPY_TARGET_DIR := $(if $(CARGO_TARGET_DIR),$(CARGO_TARGET_DIR)/wasm-clippy,)

clippy-native: ## Lint native Rust workspace (every target and feature) with warnings as errors
	cargo clippy --workspace --all-targets --all-features -- -D warnings

clippy-wasm: ## Lint WASM-bound crates for wasm32-unknown-unknown with warnings as errors
	$(if $(WASM_CLIPPY_TARGET_DIR),CARGO_TARGET_DIR="$(WASM_CLIPPY_TARGET_DIR)") cargo clippy $(addprefix -p ,$(WASM_CRATES)) --lib --target wasm32-unknown-unknown -- -D warnings
	$(if $(WASM_CLIPPY_TARGET_DIR),CARGO_TARGET_DIR="$(WASM_CLIPPY_TARGET_DIR)") cargo clippy -p authz --lib --target wasm32-unknown-unknown --no-default-features --features wasm -- -D warnings

clippy: clippy-native clippy-wasm ## Lint Rust (native and WASM, every feature) with warnings as errors

machete: ## Check for unused Rust dependencies
	@command -v cargo-machete >/dev/null 2>&1 || { \
		echo "cargo-machete is required: cargo install cargo-machete --locked"; \
		exit 1; \
	}
	cargo machete

web-install: ## Install the web dependencies (skips when lockfile and patches match)
	bash scripts/web-install.sh

web-check: ## Type-check the web application
	cd web && bun run check

web-lint: ## Lint the web application with Biome
	cd web && bun run lint

web-cache: ## Reject unchecked array reads from local storage
	cd web && bun run lint:cache

web-deadcode: ## Detect unused web files, exports, and dependencies
	cd web && bun run lint:dead

web-test: ## Run the web test suite
	cd web && bun run test

web-build: ## Build the web application
	cd web && bun run build

web-browser-test: ## Run menu z-index and hit-testing tests in Chromium
	cd web && bun run test:browser

web-storybook: ## Build the static Storybook site
	cd web && bun run build:storybook
wire: ## Write the WebSocket wire codecs from src/controller/websocket.protocol
	@bash scripts/web-install.sh
	bun scripts/wire-codegen.mjs

wire-check: ## Fail when the generated WebSocket wire codecs are out of date
	@bash scripts/web-install.sh
	bun scripts/wire-codegen.mjs --check

CHECK_CACHE_FLAGS := $(if $(filter 1 true yes,$(NO_CACHE)),--no-cache,)

static-rust: ## Static analysis for Rust-only changes (cached via check-cache.sh)
	bash scripts/check-cache.sh run $(CHECK_CACHE_FLAGS) --checks fixtures-check,no-comments,fmt-check,clippy,machete,wire-check

static-web: ## Static analysis for web-only changes (cached via check-cache.sh)
	bash scripts/check-cache.sh run $(CHECK_CACHE_FLAGS) --checks fixtures-check,no-comments,wire-check,web-check,web-lint,web-cache,web-deadcode

static: ## Static analysis for the whole repo (cached via check-cache.sh): run and fix before a change goes to review
	bash scripts/check-cache.sh run $(CHECK_CACHE_FLAGS) --checks fixtures-check,no-comments,fmt-check,clippy,clippy-wasm,machete,wire-check,web-check,web-lint,web-cache,web-deadcode

check-rust: ## Local merge gate for server-only Rust changes (cached via check-cache.sh)
	bash scripts/check-cache.sh run $(CHECK_CACHE_FLAGS) --checks fixtures-check,no-comments,fmt-check,clippy,machete,wire-check,test

check-web: ## Local merge gate for web-only changes (cached via check-cache.sh)
	bash scripts/check-cache.sh run $(CHECK_CACHE_FLAGS) --checks fixtures-check,no-comments,wire-check,web-check,web-lint,web-cache,web-deadcode,web-test,web-build

check: ## Run the full CI check set (cached via check-cache.sh; pass NO_CACHE=1 to force re-run)
	bash scripts/check-cache.sh run $(CHECK_CACHE_FLAGS) --checks fixtures-check,no-comments,fmt-check,clippy,clippy-wasm,machete,wire-check,web-check,web-lint,web-cache,web-deadcode,install-test,script-test,test,web-test

check-affected: ## Run only checks affected since main, using the content-addressed check cache
	bash scripts/check-cache.sh run

check-cached: ## Run all checks, skipping those already cached for the current inputs
	bash scripts/check-cache.sh run --all

check-cache-status: ## Show check cache hit/miss status for affected checks
	bash scripts/check-cache.sh status

merge-land: ## Land this linked worktree branch onto main via the FIFO merge queue
	bash scripts/merge-queue.sh land

merge-status: ## Show the FIFO merge queue and recent landings
	bash scripts/merge-queue.sh status

cache-prune: ## Remove dead worktree Cargo target dirs and stale WASM/check cache entries
	bash scripts/worktree-target.sh --prune

cache-gc: ## Prune dead worktree targets plus stale Cargo incremental/build artifacts (>7d)
	bash scripts/worktree-target.sh --gc

preview: ## Serve a signed-in demo preview of this checkout until stopped (a background task; then agent-env.sh wait)
	@bash scripts/agent-env.sh up

preview-down: ## Stop this checkout's preview and remove everything it started
	@bash scripts/agent-env.sh down

preview-session: ## Sign in to the running preview, add the demo when empty, print target URL
	@bash scripts/agent-session.sh --demo
PLUGIN_TOOL := cargo run -q -p planrs-plugins --bin planrs-plugin --

plugins: ## Build the example and fixture plugins, pack and sign them, and update the example indexes
	cd plugins/weather && cargo build --release --target wasm32-wasip2 --target-dir target
	cd plugins/healthcheck && cargo build --release --target wasm32-wasip2 --target-dir target
	cd plugins/fixture && cargo build --release --target wasm32-wasip2 --target-dir target
	cd plugins/fixture-background && cargo build --release --target wasm32-wasip2 --target-dir target
	$(PLUGIN_TOOL) pack --component plugins/weather/target/wasm32-wasip2/release/planrs_weather_plugin.wasm \
		--manifest plugins/weather/planrs-plugin.toml --wit plugins/weather/wit --out plugins/index/weather-0.1.0.wasm
	$(PLUGIN_TOOL) sign --plugin-file plugins/index/weather-0.1.0.wasm --key plugins/index/dev-signing-key.txt
	$(PLUGIN_TOOL) pack --component plugins/healthcheck/target/wasm32-wasip2/release/planrs_healthcheck_plugin.wasm \
		--manifest plugins/healthcheck/planrs-plugin.toml --wit plugins/healthcheck/wit --out plugins/index/healthcheck-0.1.0.wasm
	$(PLUGIN_TOOL) sign --plugin-file plugins/index/healthcheck-0.1.0.wasm --key plugins/index/dev-signing-key.txt
	$(PLUGIN_TOOL) pack --component plugins/fixture/target/wasm32-wasip2/release/planrs_fixture_plugin.wasm \
		--manifest plugins/fixture/planrs-plugin.toml --wit plugins/fixture/wit --out plugins/fixture/dist/fixture.wasm
	$(PLUGIN_TOOL) pack --component plugins/fixture-background/target/wasm32-wasip2/release/planrs_fixture_background_plugin.wasm \
		--manifest plugins/fixture-background/planrs-plugin.toml --wit plugins/fixture-background/wit --out plugins/fixture-background/dist/fixture-background.wasm
	$(PLUGIN_TOOL) index-add --index plugins/index/index.json --plugin-file plugins/index/weather-0.1.0.wasm \
		--url weather-0.1.0.wasm --name "planrs examples" --description "Example plugins for planrs development and testing."
	$(PLUGIN_TOOL) index-add --index plugins/index/index.json --plugin-file plugins/index/healthcheck-0.1.0.wasm \
		--url healthcheck-0.1.0.wasm --name "planrs examples" --description "Example plugins for planrs development and testing."
	$(PLUGIN_TOOL) index-add --index plugins/published/index.json --plugin-file plugins/index/weather-0.1.0.wasm \
		--url ../index/weather-0.1.0.wasm --name "planrs examples" --description "Published example plugins for planrs."
	$(PLUGIN_TOOL) index-add --index plugins/published/index.json --plugin-file plugins/index/healthcheck-0.1.0.wasm \
		--url ../index/healthcheck-0.1.0.wasm --name "planrs examples" --description "Published example plugins for planrs."
PLUGIN_SIGNING_KEY ?= $(HOME)/.config/planrs/plugin-developer-signing-key.txt

plugins-publish: ## Sign the example plugins with the maintainer's developer key and update plugins/published/index.json
	@test -r "$(PLUGIN_SIGNING_KEY)" || { echo "No signing key at $(PLUGIN_SIGNING_KEY) (set PLUGIN_SIGNING_KEY)."; exit 1; }
	$(PLUGIN_TOOL) sign --plugin-file plugins/index/weather-0.1.0.wasm --key "$(PLUGIN_SIGNING_KEY)"
	$(PLUGIN_TOOL) sign --plugin-file plugins/index/healthcheck-0.1.0.wasm --key "$(PLUGIN_SIGNING_KEY)"
	$(PLUGIN_TOOL) index-add --index plugins/published/index.json --plugin-file plugins/index/weather-0.1.0.wasm \
		--url ../index/weather-0.1.0.wasm --name "planrs examples" --description "Published example plugins for planrs."
	$(PLUGIN_TOOL) index-add --index plugins/published/index.json --plugin-file plugins/index/healthcheck-0.1.0.wasm \
		--url ../index/healthcheck-0.1.0.wasm --name "planrs examples" --description "Published example plugins for planrs."

THEME_TOOL := bash scripts/cargo run -q -p planrs-themes --bin planrs-theme --

themes: ## Validate, sign, and index the example themes into themes/index and themes/published
	$(THEME_TOOL) validate themes/apple-glass/theme.json
	cp themes/apple-glass/theme.json themes/index/apple-glass-1.0.0.planrstheme.json
	$(THEME_TOOL) sign --theme-file themes/index/apple-glass-1.0.0.planrstheme.json --key themes/index/dev-signing-key.txt
	$(THEME_TOOL) index-add --index themes/index/index.json --theme-file themes/index/apple-glass-1.0.0.planrstheme.json \
		--url apple-glass-1.0.0.planrstheme.json --name "planrs examples" --description "Example themes for planrs development and testing."
	$(THEME_TOOL) index-add --index themes/published/index.json --theme-file themes/index/apple-glass-1.0.0.planrstheme.json \
		--url ../index/apple-glass-1.0.0.planrstheme.json --name "planrs examples" --description "Published example themes for planrs."

verify: check web-build web-browser-test web-storybook ## Run CI checks, builds, and browser tests
