# aws-mobile-event-lakehouse

[![CI](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/workflows/ci.yml/badge.svg)](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![AWS Mobile Event Lakehouse Architecture](docs/assets/architecture-banner.png)

A reference monorepo for a mobile event pipeline on AWS: ingest over HTTP (API Gateway, WAFv2, Lambda, Firehose) into an S3 lake, run Bronze-to-Silver-to-Gold transforms (MWAA Airflow, Glue 5.0 PySpark, Apache Iceberg, dbt), and serve read-only metrics from Fastify on EKS deployed via Argo CD and Kyverno.

The repository can be tested and exercised locally without an AWS account: run `make demo` to aggregate, deduplicate, export ZSTD Parquet, and reconcile sample mobile events via DuckDB in seconds, or run `make check`, `make jobs-check`, and credential-free `cdk synth`. Live AWS resources are not deployed; every AWS-runtime assumption and 24 remaining items are documented under [Verification status](#verification-status) and [Remaining gaps](#remaining-gaps).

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
- **Known gaps are listed:** a reference client SDK, a reconciliation helper, and a list of remaining gaps, each with a next action.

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
| `services/ingest` | Lambda that serves `POST /v1/events` and `POST /v1/events/batch`, packs records, and writes them to Firehose. |
| `services/analyst-api` | Fastify API on EKS that queries Athena through the metric catalog. |
| `infra` | CDK TypeScript app with five stacks: `network`, `data`, `ingest`, `platform`, `pipeline`. |
| `jobs` | Python package (`uv`): Glue 5.0 PySpark Silver job (quarantine, circuit breaker, MERGE), Iceberg maintenance, the `reconcile` check, and a DuckDB batch CLI for local Bronze checks. |
| `dbt` | dbt Core with `dbt-athena`: staging view over Silver, incremental Gold marts (`gold_daily_active_users`, `gold_event_counts`, `gold_user_retention`), an intermediate model for first-seen cohorts, macros for the lookback window, and data tests. |
| `dags` | Amazon MWAA / Apache Airflow DAGs orchestrating Bronze → Silver → Gold and Iceberg maintenance. |
| `charts/analyst-api` | Helm chart for analyst-api. |
| `deploy/envs/<stage>` | Helm values and Argo CD Applications per environment. |
| `policies/kyverno` | ClusterPolicies that check manifests in the cluster, in `Audit` mode. |
| `.github/workflows` | CI (`ci.yml`) runs on pull requests and on pushes to `main`. The deploy workflow (`infra-deploy.yml`) is manual only and has not been used. |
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

`pnpm --filter @mel/infra exec cdk synth -c stage=sandbox` runs with no AWS credentials, including when the shared credentials and config files point to `/dev/null` (checked with `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE`). `dev` synthesizes when the AWS environment variables are unset. `prod` also synthesizes without credentials, after the repo guard and the interface endpoint security group were fixed (see the table below).

## Verification status

Verified on 2026-12-10. Unless marked "on CI", results come from a local run on Node 22.23.5.

| Item | Result | How it was checked | Next action |
|---|---|---|---|
| Lint (Biome, 92 files) | Pass | `pnpm lint`. The local `jobs/.venv` is excluded in `biome.json`. | None |
| Strict typecheck | Pass, 0 errors | `pnpm typecheck` | None |
| Unit and infra tests | Pass: 361 tests | `make check` (`pnpm test`) on Node 22.23.5: event-contract 32, client-sdk 39, ingest 61, analyst-api 106, infra 123 | None |
| Python jobs (`jobs/`) | Pass: 39 tests, ruff clean | `make jobs-check` (ruff check and format, py_compile on the DAGs, pytest). Runs in CI as the `jobs` job in `ci.yml`. Not part of `make check`. | Run the Glue job on dev (see gap 19) |
| dbt project (`dbt/`) | Parses with no deprecation warnings. Changed models render with stub variables. | `dbt parse` in a scratch copy with dbt-core 1.12.8, dbt-athena 1.11.3, and dbt_utils 1.4.2. `dbt compile` needs AWS credentials, so it was not run. | Run `dbt build` against a dev workgroup (see gap 18) |
| Coverage | Meets thresholds | `vitest run --coverage` on Node 22.23.5. Event-contract: lines 100, branches 95.83, functions 100. Client-sdk: 100 on every metric. Ingest: lines 100, branches 100, functions 96.77. Analyst-api: lines 100, branches 93.79, functions 95.23 (`athena.ts` branches 87.09). Infra lib: 100 on every metric. | Raise branch and function coverage in analyst-api (`athena.ts`) and branch coverage in `reconcile.ts`. Thresholds still pass. |
| `make check` | Pass, exit 0 | Lint, typecheck, test, synth | None |
| CDK synth sandbox, no credentials | Pass | `cdk synth` with `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` set to `/dev/null`, IMDS disabled | None |
| CDK synth dev | Pass | `cdk synth -c stage=dev`, AWS environment variables unset | None |
| CDK synth prod | Pass, no credentials, no remaining cdk-nag errors | Synth first failed for two reasons: the guard rejected the placeholder repo URL, and cdk-nag EC23 could not evaluate the interface endpoint security group because it used a CIDR token. The repo URL is now real, and the security group uses the literal CIDR from config (covered by a regression test). | None for synth. Deploying still needs `ACCOUNT_ID` and the items in "Before real use". |
| cdk-nag gate | Pass, no cross-stack warnings left | `defaultCrossStackReferences: strong` set in `cdk.json` | None |
| Dockerfile dependency layer | Pass | Copied the Dockerfile's manifest layout into a scratch directory, `pnpm install --frozen-lockfile` exit 0. The full image build is covered by the CI job below. | None |
| analyst-api smoke test on the built output | Pass on the build before the `cohort_retention` metric was added. Not re-run since. | Health, readiness, bad parameters, SIGTERM | Re-run on the built output before the next deploy |
| Glue Silver job (`jobs/src/mel_jobs/glue_silver.py`) | Pass: 39 Python tests, including partition discovery, empty-window handling, circuit breaker, and retention SQL. Spark itself was not run. | `make jobs-check`. The machine has no Java, so PySpark cannot start. | Run the job once on a Glue dev job (see gap 19) |
| Airflow DAG (`dags/lakehouse_silver_gold.py`) | Pass: ruff, format, and `py_compile`. The DAG was not imported, because Airflow is not installed here. | `make jobs-check`. `dbt ls --select source:curated.silver_events` resolves the freshness selector. | Trigger the DAG once on dev, including a run with an empty Bronze window |
| `helm lint`, `helm unittest`, `helm template` per environment | Pass on CI, not run locally | CI job `helm lint, unit tests, render per environment`, run [48488383077](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/runs/48488383077). Helm 3.22.2 is pinned because Helm 4 cannot install helm-unittest v1.3.0. The local environment has no helm binary. New tests: token read from a Secret, 60 s grace period. | None. Run `make helm-lint` on a machine with helm to re-check locally. |
| Kyverno policies (`kyverno apply`) | **Not run** | No Kyverno CLI here, and downloads were blocked for the same reason. | The static test `infra/test/policies.test.ts` checks anchor structure. Runtime behavior is not verified. |
| Lambda runtime `NODEJS_26_X` | Supported per AWS's GA announcement (November 2026). The enum exists in CDK 2.278.0. | Searched AWS docs and blogs. The general runtime page still says "public preview", so the sources conflict. The GA announcement was taken as correct. | Check the Lambda console or the runtime page once an account is available |
| helm-unittest install on CI | Pass on CI | Pinned to `v1.3.0`, run with Helm 3.22.2. Run 48488383077 installed it. The first run failed because Helm 4 rejects the plugin (commits `32a3991` and `dcc3d9e`). | None |
| `kubeconform` on rendered manifests | Pass on CI | CI job `validate rendered manifests against Kubernetes schemas`, run 48488383077. CI uses `-kubernetes-version 1.34.12` because the `kubernetes-json-schema` repo has no 1.36 schema yet (checked 2026-12-10). kubeconform `v0.8.0` is the latest release. | None |
| `docker build` of the analyst-api image | Pass on CI, not pushed | CI job `build analyst-api image (no push)`, run 48488383077. Not run locally, where no Docker daemon is available. | None |
| Dependency audit | Pass on CI | `pnpm audit --audit-level high` first failed on two critical advisories in `tinypool`, pulled in by vitest. `tinypool >=2.1.2` is now pinned in `pnpm-workspace.yaml`. Local and CI both show no high or critical findings. Seven moderate advisories remain. They are reported but do not fail the build. | Review the seven moderate advisories when there is time |
| Deploy to AWS: Athena reading JSON `map<string,string>`, Firehose dynamic partitioning, `RecordDeAggregation` and `AppendDelimiterToRecord` on a real stream (checked against AWS docs, not run), SNS alarms with a real recipient, CloudWatch publishing to a CMK-encrypted topic, the Athena DML quota of the prod account (an external review cited 20, the AWS docs cite 100), `ANALYST_API_TOKEN` from a Secret in the cluster, whether reserved concurrency of 100 executions is available without being dedicated, `PutRecordBatch` on a real Firehose, Pod Identity in a real cluster (including with `automountServiceAccountToken: false`, since the AWS docs do not say whether the projected Pod Identity token is affected), the Pod Identity agent when egress is blocked by a NetworkPolicy, Argo CD applying the AppProjects | **Not verified** | No deploy, as requested | Only when a deploy is decided |

## Remaining gaps

Second review pass, same month: the alarm used the `aws/sns` key, so CloudWatch could not publish notifications (now a dedicated CMK). Nested retries had no time budget (now 10 s per write, and each Firehose and Athena call has an `AbortSignal`). Four WAF body rules blocked valid events (now count-only; the SQLi rule is attached in count mode, see ADR 0014). analyst-api had no limit on concurrent Athena queries (now returns 503 `busy` above `ATHENA_MAX_CONCURRENCY`). Counts were converted with `Number()`, so an empty cell became 0 (now `null`). The S3 lifecycle used STANDARD_IA, which bills a 128 KB minimum per object (now Intelligent-Tiering). The sandbox had one system node (now two). Details are in [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md).

<details>
<summary>History of closed gaps</summary>

Gaps closed in the December 2026 review pass (from an external review): Athena received unquoted parameters, which broke every real query. Firehose lacked `RecordDeAggregation`, which corrupted batch data. The WAF blocked bodies over 8 KB, which blocked batches. The IAM role had an unneeded `firehose:PutRecord` permission. A 10 s Lambda timeout did not cover SDK retries. There was no reserved concurrency or alarm. The sink re-sent the whole chunk on a partial failure (now only the rejected records are re-sent). Glue did not skip malformed JSON lines. S3 had no lifecycle rules. analyst-api had no authentication (now a bearer token, [ADR 0011](docs/adr/0011-analyst-api-bearer-token.md)). Counts came back as strings. The 30 s grace period was shorter than an Athena query. The prod PDB kept only one pod. Kyverno scanned the whole system namespace. `plan` and `deploy` ran in one job. There was no `pnpm audit`. The prod VPC lacked an endpoint for EKS Auth. Earlier gaps that were already closed: `event_counts` uses `COUNT(DISTINCT event_id)`, `dt` is fixed to the documented ingest date, the Dockerfile installs only analyst-api's dependencies, the batch body cap was raised to 2 MiB to match the contract, nonexistent dates such as `2026-02-30` are rejected for the right reason, the Kyverno policy covers `initContainers` and `ephemeralContainers`, VPC flow logs have an explicit retention per stage, and the kubeconform schema version in CI was set to a published one (1.34.12).

Review pass of December 2026, final round (same day): the WAF `RateLimitPerIp` rule returns 429 instead of the default 403. The client SDK no longer drops a batch when its retries run out. `ConcurrencyLimit.release()` no longer clamps at zero. `StartQueryExecution` sends a `ClientRequestToken`. The interface endpoint security group uses a literal CIDR, so cdk-nag can check it.

</details>

These items are intentional or depend on the environment:

| # | Issue | Evidence | Next action |
|---|---|---|---|
| 1 | Duplicates stay in the lake and are removed only at query time. When a 503 makes the client retry a whole batch, duplicates still happen. | [ADR 0008](docs/adr/0008-downstream-dedupe-and-partition-time.md), [ADR 0009](docs/adr/0009-batch-endpoint-and-record-packing.md) | Accepted. If a clean table is needed, use option B from ADR 0008 |
| 2 | A late event lands in the partition of the day it arrived, not the day it happened. | [ADR 0008](docs/adr/0008-downstream-dedupe-and-partition-time.md) | Change the partition if a metric must use the time the user acted |
| 3 | The cost savings from batching have not been measured with real data. | [ADR 0009](docs/adr/0009-batch-endpoint-and-record-packing.md) | Measure the padding bytes before and after clients move to batches |
| 4 | `exactOptionalPropertyTypes` is off for infra because 4 places cannot assign a CDK class to an interface. | [ADR 0002](docs/adr/0002-cdk-typescript-over-terraform.md) | Add `\| undefined` in those 4 places, then enable the flag |
| 5 | No Karpenter, AWS Load Balancer Controller, Kyverno `verifyImages`, or DR yet. Iceberg Silver and dbt Gold now exist (PipelineStack, `jobs/`, `dbt/`), but neither has run on AWS. | [architecture.md](docs/architecture.md#6-trade-offs-and-limitations) | Out of scope for this reference project |
| 6 | Authentication is one shared token: every client with the token can read every app. There is no per-app authorization and no automatic rotation. | [ADR 0011](docs/adr/0011-analyst-api-bearer-token.md) | When several teams call the API, move to per-client tokens or OIDC |
| 7 | No image scanning (Trivy) in CI. There is no verified action ref to pin by SHA. `pnpm audit` is in place. | [ci.yml](.github/workflows/ci.yml) | Add it once an action can be pinned by a verified SHA |
| 8 | Bronze is still JSON. Silver is Iceberg and Gold is dbt (PipelineStack, `jobs/`, `dbt/`), but neither has run on AWS. The conditions for moving the analyst-api read path are recorded, not measured with real data. | [ADR 0012](docs/adr/0012-lake-format-and-stack-coupling-triggers.md) | Measure against the triggers in ADR 0012. See gap 20 for the read path. |
| 9 | CPU-based HPA is a weak signal for a service that waits on Athena. CPU stays low while queries pile up. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md), [prod values](deploy/envs/prod/analyst-api.values.yaml) | Measure the rate of 503 `busy` responses, then add a custom metric. Keep the CPU HPA until then. |
| 10 | The account's Athena DML quota is unconfirmed. If it is 20, 10 pods × 2 queries would use up the quota and block ETL and the console. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Read the prod Service Quotas before deploying, then set `maxConcurrency` or `maxReplicas` to match |
| 11 | The WAF only counts the four body rules and the SQLi rule, so matching payloads still reach Lambda. Lambda validates the schema but does not filter content. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Read the WAF count metrics for two weeks of real traffic, then decide whether to block |
| 12 | Intelligent-Tiering monitoring is billed per object, and Firehose creates many small files. Not yet checked against the price list. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md), [data-stack.ts](infra/lib/stacks/data-stack.ts) | Count objects per day, check the S3 price list, then confirm the choice |
| 13 | The client SDK is a reference implementation and is not wired into a real app. The queue is in memory only, so unsent events are lost when the app closes. | [client-sdk](packages/client-sdk/src/queue.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Integrate into one real app, then decide on durable queue storage |
| 14 | The `findLoss` reconciliation exists in TypeScript and in Python (`jobs/`), but nothing feeds it accepted counts. Same root cause as gap 21. | [reconcile.ts](packages/event-contract/src/reconcile.ts), [reconcile.py](jobs/src/mel_jobs/reconcile.py), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | See gap 21 |
| 15 | The alarm email is optional, and no address is set. The recipient must confirm the AWS link before receiving alerts. | [ingest-stack.ts](infra/lib/stacks/ingest-stack.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Set `alarmEmail` for the stage that needs it, then confirm the link |
| 16 | The WAF threshold of 2000 requests per 5 minutes per IP has not been measured on real traffic. NAT or carrier networks can put many valid users behind one IP, and they would get 429 and clients would pause sending. | [ingest-stack.ts](infra/lib/stacks/ingest-stack.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | After deploy, read the count of 429 responses in the WAF metrics, then tune `wafRateLimitPer5Min` from the data |
| 17 | The Silver `MERGE` only matches target rows inside the lookback window. A retry that arrives after the window is inserted as a second row, so Silver can hold duplicate `event_id`s. Gold stays correct because it counts `COUNT(DISTINCT event_id)`. Silver does not. Removing the lower bound fixes it, but the MERGE then scans all of Silver. | [glue_silver.py](jobs/src/mel_jobs/glue_silver.py), [ADR 0016](docs/adr/0016-single-orchestrator-and-direct-merge.md) | Decide: full-history match (cost) or accept duplicates and dedupe in a staging view. Measure how many retries arrive after 3 days. |
| 18 | The dbt models have been parsed and rendered with stub variables, not run. `int_user_first_seen` is now a merge, and it has not been compared with a full recompute. | [dbt/](dbt/) | Run `dbt build` against a dev Athena workgroup, then compare `int_user_first_seen` with `SELECT app_id, user_pseudo_id, MIN(received_day_utc)` over the full history |
| 19 | Untested on AWS: the Glue IAM changes (log-stream ARN, `PutMetricData` namespace condition), the `_metadata.file_path` read and partition discovery in the Silver job, the quarantine retention `DELETE`, and the Airflow `append_env` change. The `jobs` CI job runs lint and unit tests, not Spark. | [pipeline-stack.ts](infra/lib/stacks/pipeline-stack.ts), [glue_silver.py](jobs/src/mel_jobs/glue_silver.py), [iceberg_maintenance.py](jobs/src/mel_jobs/iceberg_maintenance.py), [DAG](dags/lakehouse_silver_gold.py) | Deploy to dev, run the Glue job once, and read its logs for AccessDenied and Spark read errors |
| 20 | Partly closed. `cohort_retention` reads the Gold `gold_user_retention` table (`ATHENA_CURATED_DATABASE`), with integer counts. `daily_active_users` and `event_counts` still read the Bronze `events` table. Bronze keeps duplicates and quarantined rows, so those two can differ from Gold. Gold is built after the dbt gate and is not measured against Bronze. | [queries.ts](services/analyst-api/src/queries.ts), [app.ts](services/analyst-api/src/app.ts) | Decide whether DAU and event counts move to Gold too, or stay on Bronze with the near-real-time SLA stated. Then compare the two on real data. |
| 21 | Reconciliation is not wired. No job writes accepted counts per app and day, so `reconcile` has no input. Loss between ingest and Bronze is not measured. | [reconcile.py](jobs/src/mel_jobs/reconcile.py), [DAG](dags/lakehouse_silver_gold.py) | Persist accepted counts per app and `dt`, then run `reconcile` before the Silver task |
| 22 | Partly closed. The DAG runs `dbt source freshness` on `silver_events` after Gold, with `all_done`, so it still runs when Bronze is empty and the short-circuit skips Silver and Gold. A stale day fails the run visibly without blocking the marts. The lookback is still fixed, and `catchup=False`, so an outage longer than `lookback_days` leaves days unprocessed until someone backfills them. Freshness has not run on Athena. | [DAG](dags/lakehouse_silver_gold.py), [sources.yml](dbt/models/staging/sources.yml) | After an outage, trigger the DAG with a wider `lookback_days`. Watch the first freshness results on dev, since a quiet day can alert. |
| 23 | No erasure path. A Silver `DELETE` by `user_pseudo_id` leaves the same events in Bronze JSON and in the quarantine `raw_payload`. | [glue_silver.py](jobs/src/mel_jobs/glue_silver.py), [data-stack.ts](infra/lib/stacks/data-stack.ts) | Design one erasure job that covers Bronze, Silver, quarantine, and both Gold models before handling any real deletion request |
| 24 | Glue runs on a fixed worker count (2 in dev, 5 in prod) with auto scaling off. Quiet days and spikes cost the same. | [config.ts](infra/lib/config.ts) | Measure job duration and Bronze volume on dev, then decide whether auto scaling is worth it |

## Before real use

- **`ACCOUNT_ID`** in `deploy/envs/*/analyst-api.values.yaml` (the ECR URL). There is no real account yet.
- **GitOps repo URL** is already the real URL, `https://github.com/congtran18/aws-mobile-event-lakehouse.git`, set as `GITOPS_REPO_URL` in [infra/lib/config.ts](infra/lib/config.ts). The `prod` stage refuses to synthesize if this URL still contains `CHANGE-ME` or is not an HTTPS GitHub URL. If you fork the repo, change the URL in `config.ts` and in every `deploy/envs/*/*.application.yaml` file.
- **GitHub environments and IAM roles** for the `infra-deploy.yml` workflow, following the instructions at the top of that file.
- **analyst-api needs `ATHENA_CURATED_DATABASE`.** The pod refuses to start without it. Ship the image and the values file in the same change, so a new image never runs with old values.
- **MWAA environment variables.** The DAG reads `MEL_STAGE` (default `prod`), `MEL_LAKE_BUCKET`, `MEL_CURATED_BUCKET`, `MEL_CURATED_DATABASE`, and `MEL_GLUE_SILVER_JOB`. Without them it falls back to `mel-<stage>-*` names, so set them whenever the stage names differ.
- **dbt profile.** Copy `dbt/profiles.yml.example` to `~/.dbt/profiles.yml`, then set the workgroup, staging bucket, and region for the stage.

## Default decisions in use

Each technical decision is recorded as an ADR. This section lists only the defaults that apply to the whole project:

| Decision | Default | Reason | Reverse it when |
|---|---|---|---|
| Architecture | Hybrid: serverless for ingest and the lake, EKS for analyst-api | Ingest needs no cluster, and the query API needs a long-running service | The whole system needs to run on EKS |
| IaC | CDK TypeScript | Same language as the app | The team has standardized on Terraform |
| Region | `ap-southeast-1` | No requirement about user location or data residency has been set. | A different region is required |
| Runtime environment | Local only | Reference project, not deployed | A deploy is decided |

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
| [0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Close the gaps with prod without deploying |
| [0015](docs/adr/0015-production-medallion-iceberg-dbt-airflow.md) | Production Medallion lakehouse with Iceberg, Glue 5.0, dbt, and Airflow (partly superseded by 0016) |
| [0016](docs/adr/0016-single-orchestrator-and-direct-merge.md) | Airflow as the only scheduler, and direct MERGE into Silver without a WAP branch |

**Runbooks** (what to do during an incident):

- [ingest 5xx](docs/runbooks/ingest-5xx.md)
- [analyst-api overload, 502/504](docs/runbooks/analyst-api-overload.md)
- [analyst-api token](docs/runbooks/analyst-api-token.md)
- [Argo CD rollback](docs/runbooks/argo-rollback.md)

## License

Released under the [MIT License](LICENSE). Reuse, adapt, and build on top of this blueprint freely.
