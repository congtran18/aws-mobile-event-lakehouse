# Entry points for humans and CI. Every target must be runnable without AWS credentials.

.PHONY: help install check lint typecheck test synth helm-lint jobs-check demo format clean

help: ## Show available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-14s %s\n", $$1, $$2}'

install: ## Install workspace dependencies from the lockfile
	pnpm install --frozen-lockfile

lint: ## Biome lint and format check
	pnpm lint

typecheck: ## TypeScript strict type check for every workspace
	pnpm typecheck

test: ## Unit and infrastructure assertion tests
	pnpm test

synth: ## Synthesize CloudFormation templates and run cdk-nag (no AWS calls)
	pnpm --filter @mel/infra synth

helm-lint: ## Lint, unit-test, and render the chart against every environment's real values (needs helm)
	helm unittest charts/analyst-api
	for env in sandbox dev prod; do \
		helm lint charts/analyst-api -f deploy/envs/$$env/analyst-api.values.yaml || exit 1; \
		helm template analyst-api charts/analyst-api -f deploy/envs/$$env/analyst-api.values.yaml > /dev/null || exit 1; \
	done

format: ## Apply Biome formatting and safe fixes
	pnpm format

check: lint typecheck test synth ## Everything CI runs (TypeScript/CDK)

jobs-check: ## Lint, format-check, and test Python jobs and Airflow DAGs (needs uv)
	cd jobs && uv run ruff check . ../dags && uv run ruff format --check . ../dags && uv run python -m py_compile ../dags/*.py && uv run pytest -v

demo: ## Run local DuckDB lakehouse counts, ZSTD Parquet export, and reconciliation (no AWS needed)
	@rm -rf .demo-out/parquet
	@echo "1) Distinct events per app & UTC day (Bronze -> DuckDB):"
	@cd jobs && uv run mel-jobs counts ../examples/demo-events.jsonl
	@echo "2) Exporting deduplicated, partitioned ZSTD Parquet (ADR 0008):"
	@cd jobs && uv run mel-jobs export ../examples/demo-events.jsonl ../.demo-out/parquet
	@echo "3) Checking accepted vs landed counts (0.1% loss threshold):"
	@cd jobs && uv run mel-jobs reconcile ../examples/reconcile-accepted.json ../examples/reconcile-landed.json

clean: ## Remove build outputs. Deliberately leaves node_modules alone.
	rm -rf services/*/dist packages/*/dist infra/cdk.out .demo-out
