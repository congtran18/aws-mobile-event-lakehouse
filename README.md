# aws-mobile-event-lakehouse

[![CI](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/workflows/ci.yml/badge.svg)](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![AWS Mobile Event Lakehouse Architecture](docs/assets/architecture-banner.png)

A reference monorepo for a mobile event pipeline on AWS: ingest over HTTP (API Gateway, WAFv2, Lambda, Firehose) into an S3 lake, run Bronze-to-Silver-to-Gold transforms (MWAA Airflow, Glue 5.0 PySpark, Apache Iceberg, dbt), and serve read-only metrics from Fastify on EKS deployed via Argo CD and Kyverno.

The repository can be exercised locally without AWS credentials: run `make demo` to aggregate, deduplicate, export ZSTD Parquet, and reconcile sample mobile events via DuckDB in seconds, or run `make check`, `make jobs-check`, and credential-free `cdk synth`. Stage deployments to AWS run through GitHub OIDC (`infra-deploy.yml`) and Argo CD GitOps.

## Try it locally in 5 seconds (no AWS account)

Run the Bronze-to-Parquet batch pipeline locally against sample mobile events (including an across-midnight retry duplicate per [ADR 0008](docs/adr/0008-downstream-dedupe-and-partition-time.md)):

```bash
git clone https://github.com/congtran18/aws-mobile-event-lakehouse.git
cd aws-mobile-event-lakehouse
make demo
```

```text
1) Distinct events per app & UTC day (Bronze -> DuckDB):
android_shop 2026-12-11 1
ios_shop 2026-12-10 3
ios_shop 2026-12-11 1

2) Exporting deduplicated, partitioned ZSTD Parquet (ADR 0008):
wrote 4 rows to ../.demo-out/parquet

3) Checking accepted vs landed counts (0.1% loss threshold):
reconciliation passed: no loss above threshold
```

## Overview

- **Serverless ingest:** API Gateway → WAF → Lambda → Firehose → S3 (JSON lines, partitioned by `app_id` and `dt`). There are no servers to operate.
- **One shared event contract:** the Zod schema in `packages/event-contract` is imported by ingest, analyst-api, the client SDK, and infra. The two sides cannot drift apart silently. The Python jobs load the same contract from `lake-schema.json`, and `jobs/tests/test_contract.py` fails if their column map differs from `lake.ts`.
- **Batch lakehouse:** Airflow (MWAA) runs a Glue 5.0 PySpark job that writes Bronze into a quarantine table and an Iceberg Silver table, using a circuit breaker and a MERGE on `event_id`. dbt then builds the Gold marts and runs data tests.
- **Controlled queries:** analyst-api accepts a metric name and parameters, never SQL. Every query runs through Athena with a timeout, a concurrency limit, and `StopQueryExecution` on failure.
- **GitOps delivery:** Argo CD pulls manifests from Git, the Helm chart is hardened, Kyverno checks manifests in the cluster, and cdk-nag checks the CDK output.
- **Operational trade-offs & roadmap:** Includes a reference client SDK, a reconciliation helper (`findLoss`), and documented architectural trade-offs with clear upgrade triggers.

## Engineering controls in code

| Area | What is enforced | Where to inspect |
|---|---|---|
| **Data contracts & quality** | Zod wire validation, Python/TS column-drift pytest gate, Iceberg `quarantine_events`, 0.1% circuit breaker, `event_id` deduplication, dbt tests + freshness checks | [lake.ts](packages/event-contract/src/lake.ts), [test_contract.py](jobs/tests/test_contract.py), [glue_silver.py](jobs/src/mel_jobs/glue_silver.py), [dbt/](dbt/) |
| **FinOps & Athena caps** | Multi-event Firehose record packing, partial-batch retries only, partition-scoped metric catalog (no raw SQL), Athena bytes-scanned cutoff, `ATHENA_MAX_CONCURRENCY`, `StopQueryExecution` on timeout | [records.ts](services/ingest/src/records.ts), [queries.ts](services/analyst-api/src/queries.ts), [athena.ts](services/analyst-api/src/athena.ts) |
| **Security & hardening** | WAFv2 rate limit (`429`) + body caps, SSE-KMS, EKS Pod Identity (no long-lived keys), bearer token from Secret, non-root `readOnlyRootFilesystem` Helm pods, Kyverno policies, `cdk-nag` | [policies/kyverno/](policies/kyverno/), [deployment.yaml](charts/analyst-api/templates/deployment.yaml), [infra/](infra/lib/stacks/) |
| **GitOps & verification** | Two Argo CD AppProjects (`infra` vs `apps`), `helm-unittest`, `kubeconform` Kubernetes schema checks, DuckDB local batch/reconciliation CLI, 16 ADRs, 4 runbooks | [gitops.ts](infra/lib/gitops.ts), [ci.yml](.github/workflows/ci.yml), [docs/adr/](docs/adr/), [docs/runbooks/](docs/runbooks/) |

## Architecture

```mermaid
flowchart LR
  app[Mobile app] -->|POST /v1/events<br/>POST /v1/events/batch| apigw[API Gateway REST]
  apigw --> waf[WAFv2: managed rules + rate limit per IP]
  waf --> lambda[Lambda ingest<br/>arm64, Node 26]
  lambda -->|PutRecordBatch| fh[Firehose<br/>split records, partition by app_id]
  fh -->|events/app_id=…/dt=…/| s3[(S3 lake<br/>JSON lines, SSE-KMS)]
  fh -.->|delivery failures| errs[(S3 errors/)]
  s3 --- glue[Glue catalog<br/>partition projection]
  analyst[analyst-api<br/>Fastify on EKS] -->|StartQueryExecution| athena[Athena workgroup<br/>bytes-scanned cutoff]
  athena --> glue
  athena --> s3
  athena -->|results| results[(S3 results<br/>SSE-KMS)]
  analyst -->|GET /v1/apps/:id/metrics/:metric| client[Internal client]
```

The batch path (Bronze to Silver to Gold) is separate from the request path above:

```mermaid
flowchart LR
  bronze[(Bronze S3 lake<br/>events JSON.GZ)] -->|check_bronze_partition_ready| glue[Glue 5.0 PySpark<br/>Silver job]
  glue -->|malformed rows| quarantine[(quarantine_events<br/>Iceberg)]
  glue -->|circuit breaker, then MERGE on event_id| silver[(silver_events<br/>Iceberg)]
  silver -->|dbt build| gold[(gold_daily_active_users<br/>gold_event_counts<br/>gold_user_retention)]
  silver -->|dbt source freshness| alert[Freshness alert]
```

The data flow, security boundaries, and GitOps flow are described in [docs/architecture.md](docs/architecture.md).

## Where to start

| Order | File | Why read it |
|---|---|---|
| 1 | [docs/architecture.md](docs/architecture.md) | Data flow diagram, security boundaries, GitOps flow |
| 2 | [packages/event-contract/src/event.ts](packages/event-contract/src/event.ts) | The event contract: the one thing both sides rely on |
| 3 | [services/ingest/src/handler.ts](services/ingest/src/handler.ts) | Validation, enrichment, and mapping errors to HTTP status codes |
| 4 | [services/ingest/src/records.ts](services/ingest/src/records.ts) | Packing several events into one Firehose record to cut cost |
| 5 | [infra/lib/stacks/data-stack.ts](infra/lib/stacks/data-stack.ts) | Firehose, S3 lake, Glue partition projection, Athena workgroup |
| 6 | [dags/lakehouse_silver_gold.py](dags/lakehouse_silver_gold.py) | Batch order: window, short-circuit on empty Bronze, Glue, dbt, freshness |
| 7 | [jobs/src/mel_jobs/glue_silver.py](jobs/src/mel_jobs/glue_silver.py) | Bronze to Silver: partition discovery, quarantine, circuit breaker, MERGE |
| 8 | [dbt/models/marts/gold_user_retention.sql](dbt/models/marts/gold_user_retention.sql) | Incremental cohort retention and its lookback bounds |
| 9 | [services/analyst-api/src/queries.ts](services/analyst-api/src/queries.ts) | The metric catalog: clients never send SQL |
| 10 | [services/analyst-api/src/athena.ts](services/analyst-api/src/athena.ts) | Polling with backoff, timeouts, and `StopQueryExecution` |
| 11 | [infra/lib/stacks/platform-stack.ts](infra/lib/stacks/platform-stack.ts) | EKS, Pod Identity, namespace, Argo CD |
| 12 | [infra/lib/gitops.ts](infra/lib/gitops.ts) | The two AppProjects and the root Application |
| 13 | [charts/analyst-api/templates/deployment.yaml](charts/analyst-api/templates/deployment.yaml) | Pod hardening |
| 14 | [deploy/envs/](deploy/envs/) | Per-environment values and Argo CD Applications |
| 15 | [docs/adr/](docs/adr/) | The reason behind each decision |

## Repository layout

| Path | Role |
|---|---|
| `packages/event-contract` | Zod schemas for events, batches, and lake columns. Shared by ingest, analyst-api, and infra. |
| `packages/client-sdk` | Reference client: validates events, keeps a bounded queue, retries with jittered backoff. |
| `services/ingest` | Lambda that serves `POST /v1/events` and `POST /v1/events/batch` (JSON or `Content-Encoding: gzip`), packs records, and writes them to Firehose. |
| `services/analyst-api` | Fastify API on EKS with bounded TTL/singleflight cache, per-app scoped tokens, and parameterized Athena queries. |
| `infra` | CDK TypeScript app with five stacks: `network`, `data`, `ingest`, `platform`, `pipeline`. |
| `jobs` | Python package (`uv`): Glue 5.0 PySpark Silver job (quarantine, circuit breaker, MERGE), Iceberg maintenance, the `reconcile` check, and a DuckDB batch CLI for local Bronze checks. |
| `dbt` | dbt Core with `dbt-athena`: staging view over Silver, incremental Gold marts (`gold_daily_active_users`, `gold_event_counts`, `gold_daily_monetization`, `gold_version_health`, `gold_user_retention`), an intermediate model for first-seen cohorts, macros for the lookback window, and data tests. |
| `dags` | Amazon MWAA / Apache Airflow DAGs orchestrating Bronze → Silver → Gold and Iceberg maintenance. |
| `charts/analyst-api` | Helm chart for analyst-api. |
| `deploy/envs/<stage>` | Helm values and Argo CD Applications per environment. |
| `policies/kyverno` | ClusterPolicies that check manifests in the cluster, in `Audit` mode. |
| `.github/workflows` | CI (`ci.yml`) runs on pull requests and pushes to `main`. Manual OIDC deployment workflow (`infra-deploy.yml`) splits `plan` (`cdk diff`) and `deploy` (`cdk deploy`) across GitHub Environments. |
| `docs` | `architecture.md`, `adr/` (16 decisions), `runbooks/` (ingest 5xx, analyst-api overload and 502/504, token, Argo rollback). |

## Getting started

For the 5-second DuckDB demo (no AWS account or Node setup needed), see [Try it locally in 5 seconds](#try-it-locally-in-5-seconds-no-aws-account).

### Full workspace verification

**Requirements:**

- Node 22.23.5 (pinned in `.nvmrc`). `engines` accepts `>=22.12.0`, but Node 22.11 fails with a `require(esm)` error from `cookie@2` when running the Fastify tests.
- pnpm 12.5.1 (pinned in the `packageManager` field of `package.json`).
- `make`. `helm` and the `helm-unittest` plugin are only needed for `make helm-lint`.
- Python 3.12 and [uv](https://docs.astral.sh/uv/) for `make jobs-check`. The jobs package is in `jobs/`, and its lockfile is `jobs/uv.lock`.
- dbt is optional. `dbt parse` needs `dbt-athena` and a profile copied from `dbt/profiles.yml.example`. Nothing in `make check` runs dbt.

```bash
git clone https://github.com/congtran18/aws-mobile-event-lakehouse.git
cd aws-mobile-event-lakehouse
nvm use            # reads .nvmrc
make install       # pnpm install --frozen-lockfile
make check         # lint + typecheck + test + synth, the same steps CI runs
```

### Commands

| Command | What it does |
|---|---|
| `make help` | Lists the targets |
| `make install` | Installs dependencies from the lockfile |
| `make lint` | Biome lint and format check |
| `make typecheck` | Strict TypeScript check for every workspace |
| `make test` | Unit tests and infra assertion tests |
| `make synth` | Synthesizes CloudFormation and runs cdk-nag, with no AWS calls |
| `make helm-lint` | Lints, unit-tests, and renders the chart against each environment's values (needs helm) |
| `make format` | Biome formatting and safe fixes |
| `make jobs-check` | Python jobs and DAGs: ruff check and format, `py_compile` on the DAGs, pytest (needs uv) |
| `make demo` | Runs local DuckDB counts, ZSTD Parquet export, and reconciliation on `examples/` |
| `make check` | Everything CI runs for the TypeScript and CDK side: lint, typecheck, test, synth |
| `make clean` | Removes `dist` and `cdk.out`, keeps `node_modules` |

### Synth without credentials

`pnpm --filter @mel/infra exec cdk synth -c stage=sandbox` runs with no AWS credentials, including when `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` point to `/dev/null`. `dev` and `prod` synthesize cleanly without credentials as well, enforced by the GitOps repo guard and literal VPC CIDR rules in `NetworkStack`.

## Verification & CI gates

Every pull request and push to `main` validates the codebase through [ci.yml](.github/workflows/ci.yml) on Node `22.23.5` and Python `3.12`:

| Gate | Scope | How it is verified |
|---|---|---|
| Lint & formatting | Biome across 92 TS/JS/JSON files; Ruff across `jobs/` & `dags/` | `pnpm lint`, `make jobs-check` (`ruff check`, `ruff format --check`, `py_compile`) |
| Type checking | Strict TypeScript across all 5 workspaces | `pnpm typecheck` (`tsc --noEmit`) |
| Unit & infra tests | Vitest unit & CDK assertion suites across all 5 workspaces (`event-contract`, `client-sdk`, `ingest`, `analyst-api`, `infra`) + Python `pytest` suite | `pnpm test`, `make jobs-check` |
| Coverage | Enforced Vitest thresholds (`event-contract`, `client-sdk`, `ingest`, `analyst-api`, `infra`) | `vitest run --coverage` |
| Security & CDK synth | `cdk-nag` `AwsSolutions` validation across `sandbox`, `dev`, and `prod` | `make synth`, `infra/test/compliance.test.ts` |
| Helm & Kubernetes | Chart lint, `helm-unittest` suites, per-stage template rendering, and `kubeconform` (`v1.34.12` strict schema validation) | `make helm-lint`, CI `chart` & `manifests` jobs |
| Container & dependencies | Multi-stage non-root `analyst-api` Docker build + dependency audit (`high`/`critical` gate) | CI `image` job, `pnpm audit --audit-level high` |
| dbt project | Schema & macro parsing (`dbt-core` 1.12.8, `dbt-athena` 1.11.3, `dbt_utils` 1.4.2) | `dbt parse` |

## Deployment prerequisites

Before deploying a stage (`sandbox`, `dev`, `prod`) into an AWS account:

- **ECR account ID:** Replace `ACCOUNT_ID` in `deploy/envs/<stage>/analyst-api.values.yaml` with the target AWS ECR account ID and push the `analyst-api` image.
- **GitOps repo URL:** Configured in [infra/lib/config.ts](infra/lib/config.ts) (`GITOPS_REPO_URL`) and `deploy/envs/*/*.application.yaml`. `prod` synthesis rejects placeholder or non-HTTPS GitHub URLs.
- **GitHub OIDC environments:** Configure `sandbox`, `dev`, and `prod` GitHub Environments with `DEPLOY_ROLE_ARN_<STAGE>` and required reviewers for [infra-deploy.yml](.github/workflows/infra-deploy.yml).
- **Kubernetes Secret:** Create the `analyst-api-token` Secret (`ANALYST_API_TOKEN`, ≥ 32 chars) in the `analytics` namespace per the [token runbook](docs/runbooks/analyst-api-token.md); pods require `ATHENA_CURATED_DATABASE` and fail closed without the Secret.
- **MWAA & dbt configuration:** Set `MEL_STAGE`, `MEL_LAKE_BUCKET`, `MEL_CURATED_BUCKET`, `MEL_CURATED_DATABASE`, and `MEL_GLUE_SILVER_JOB` in MWAA (defaults follow `mel-<stage>-*`), and configure `~/.dbt/profiles.yml` from [dbt/profiles.yml.example](dbt/profiles.yml.example).
- **Quotas & alerts:** Set `alarmEmail` in [infra/lib/config.ts](infra/lib/config.ts) and confirm the SNS subscription; verify the target region's Athena DML concurrency quota before scaling `maxReplicas × maxConcurrency`.

## Architecture trade-offs & roadmap

| Area | Current design | Future evolution / upgrade trigger | Reference |
|---|---|---|---|
| **Bronze vs Gold reads** | `daily_active_users` and `event_counts` read Bronze JSON for near-real-time freshness, while `curated_daily_active_users`, `curated_event_counts`, `curated_monetization`, `curated_version_health`, and `cohort_retention` read Iceberg Gold marts (`gold_*`) | Deprecate Bronze metrics once sub-day Gold micro-batches are enabled | [queries.ts](services/analyst-api/src/queries.ts) |
| **Athena quota & caching** | Bounded LRU/TTL cache (`CACHE_CURATED_TTL_MS=300000`, `CACHE_LAKE_TTL_MS=30000`) + singleflight coalescing avoids redundant Athena scans | Add distributed Redis cache if horizontal pod count grows beyond local cache hit efficiency | [cache.ts](services/analyst-api/src/cache.ts) |
| **At-least-once & late retries** | Silver `MERGE INTO` bounds target matching to `[window_start, ...]` for partition pruning; retries arriving past `lookback_days` are deduplicated at Gold via `COUNT(DISTINCT event_id)` | Widen matching window or add a Silver deduplication view if late retries > 3 days become material | [glue_silver.py](jobs/src/mel_jobs/glue_silver.py), [ADR 0016](docs/adr/0016-single-orchestrator-and-direct-merge.md) |
| **Reconciliation feed** | `findLoss` is implemented in TS and Python (`mel-jobs reconcile`); `ingest` emits `dt` + `app_counts` logs and `aggregate_ingest_log_counts` parses CloudWatch Logs Insights rows | Automate daily pre-Silver `reconcile` invocation inside Airflow via boto3 Logs Insights | [handler.ts](services/ingest/src/handler.ts), [reconcile.py](jobs/src/mel_jobs/reconcile.py) |
| **SDK persistence & auth** | Client SDK provides `EventStorage` persistence hook; `ingest` supports gzip uploads; `analyst-api` supports dual-token rotation and `ANALYST_API_APP_TOKENS` per-app isolation | Wire platform-specific SQLite/MMKV storage in mobile apps; add OIDC/JWT when onboarding external BI consumers | [client-sdk](packages/client-sdk/src/queue.ts), [app.ts](services/analyst-api/src/app.ts) |
| **User erasure (GDPR)** | Silver/Quarantine live in Iceberg, while Bronze retains raw append-only JSON | Build a coordinated erasure workflow across Bronze JSON, `quarantine_events`, `silver_events`, and Gold marts | [glue_silver.py](jobs/src/mel_jobs/glue_silver.py), [data-stack.ts](infra/lib/stacks/data-stack.ts) |
| **Scaling & FinOps tuning** | Glue 5.0 auto-scaling (`--enable-auto-scaling`) capped at `glueWorkerCount`, CPU-based HPA on `analyst-api`, WAF body & SQLi rules in count mode | Move HPA to a custom `503 busy` / Athena-concurrency metric and promote WAF rules to block after traffic baselining | [pipeline-stack.ts](infra/lib/stacks/pipeline-stack.ts), [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) |
| **EKS platform extensions** | Managed system nodegroup, `ClusterIP` service, Kyverno policies in `Audit` mode | Add Karpenter, AWS Load Balancer Controller for internal ALB ingress, Kyverno `verifyImages`, and Trivy image scanning pinned by SHA | [architecture.md](docs/architecture.md#6-trade-offs-and-limitations) |

## Default architecture choices

Each technical decision is recorded as an ADR. These defaults apply across the repository:

| Decision | Default | Reason | Reverse it when |
|---|---|---|---|
| Architecture | Hybrid: serverless for ingest and the lake, EKS for analyst-api | Ingest needs no cluster, and the query API needs a long-running service | The whole system needs to run on EKS |
| IaC | CDK TypeScript | Same language and toolchain as the application services | The team standardizes on Terraform |
| Region | `ap-southeast-1` | Single-region baseline configuration | Data residency requires another region |

## Documentation

**Architecture Decision Records** (the reasoning behind each decision):

| ADR | Topic |
|---|---|
| [0001](docs/adr/0001-hybrid-serverless-and-eks.md) | Hybrid architecture, serverless for ingest, EKS for the query API |
| [0002](docs/adr/0002-cdk-typescript-over-terraform.md) | CDK TypeScript instead of Terraform |
| [0003](docs/adr/0003-gitops-pull-with-argo-cd.md) | Pull-based GitOps with Argo CD |
| [0004](docs/adr/0004-pod-identity-over-irsa.md) | EKS Pod Identity instead of IRSA |
| [0005](docs/adr/0005-json-lake-before-iceberg.md) | JSON lines lake first, no Iceberg or Parquet yet |
| [0006](docs/adr/0006-metric-catalog-no-user-sql.md) | Fixed metric catalog, clients do not send SQL |
| [0007](docs/adr/0007-cdk-nag-as-synth-gate.md) | cdk-nag as a blocking gate at synth time |
| [0008](docs/adr/0008-downstream-dedupe-and-partition-time.md) | Deduplicate at query time and partition by receive time |
| [0009](docs/adr/0009-batch-endpoint-and-record-packing.md) | Batch endpoint and packing multiple events into one Firehose record |
| [0010](docs/adr/0010-gitops-appprojects-and-root-scope.md) | Two AppProjects in Argo CD and the scope of the root Application |
| [0011](docs/adr/0011-analyst-api-bearer-token.md) | Authenticate analyst-api with a bearer token from a Kubernetes Secret |
| [0012](docs/adr/0012-lake-format-and-stack-coupling-triggers.md) | Conditions for moving to Parquet/Iceberg and how stacks stay linked |
| [0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Time budgets, concurrency limits, WAF body counting, and the alarm KMS key |
| [0014](docs/adr/0014-client-sdk-reconciliation-and-waf-hardening.md) | Client SDK, reconciliation, and WAF hardening |
| [0015](docs/adr/0015-production-medallion-iceberg-dbt-airflow.md) | Production Medallion lakehouse with Iceberg, Glue 5.0, dbt, and Airflow (partly superseded by 0016) |
| [0016](docs/adr/0016-single-orchestrator-and-direct-merge.md) | Airflow as the only scheduler, and direct MERGE into Silver without a WAP branch |

**Runbooks** (what to do during an incident):

- [ingest 5xx](docs/runbooks/ingest-5xx.md)
- [analyst-api overload, 502/504](docs/runbooks/analyst-api-overload.md)
- [analyst-api token](docs/runbooks/analyst-api-token.md)
- [Argo CD rollback](docs/runbooks/argo-rollback.md)

## License

Released under the [MIT License](LICENSE). Reuse, adapt, and build on top of this blueprint freely.
