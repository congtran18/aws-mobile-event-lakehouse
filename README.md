# aws-mobile-event-lakehouse

A reference monorepo for a mobile event pipeline on AWS: it accepts events over HTTP, writes them to a data lake, queries them with Athena, and serves metrics through an API running on EKS, deployed with GitOps.

The repo is meant for **reading and understanding the architecture**. Nothing in it creates AWS resources.

## Overview

- **Serverless ingest:** API Gateway → WAF → Lambda → Firehose → S3 (JSON lines, partitioned by `app_id` and `dt`). There are no servers to operate.
- **One shared event contract:** the Zod schema in `packages/event-contract` is imported by ingest, analyst-api, the client SDK, and infra. The two sides cannot drift apart silently.
- **Controlled queries:** analyst-api accepts a metric name and parameters, never SQL. Every query runs through Athena with a timeout, a concurrency limit, and `StopQueryExecution` on failure.
- **GitOps delivery:** Argo CD pulls manifests from Git, the Helm chart is hardened, Kyverno checks manifests in the cluster, and cdk-nag checks the CDK output.
- **Known gaps are listed:** a reference client SDK, a reconciliation helper, and a list of remaining gaps, each with a next action.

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

The data flow, security boundaries, and GitOps flow are described in [docs/architecture.md](docs/architecture.md).

## Where to start

| Order | File | Why read it |
|---|---|---|
| 1 | [docs/architecture.md](docs/architecture.md) | Data flow diagram, security boundaries, GitOps flow |
| 2 | [packages/event-contract/src/event.ts](packages/event-contract/src/event.ts) | The event contract: the one thing both sides rely on |
| 3 | [services/ingest/src/handler.ts](services/ingest/src/handler.ts) | Validation, enrichment, and mapping errors to HTTP status codes |
| 4 | [services/ingest/src/records.ts](services/ingest/src/records.ts) | Packing several events into one Firehose record to cut cost |
| 5 | [infra/lib/stacks/data-stack.ts](infra/lib/stacks/data-stack.ts) | Firehose, S3 lake, Glue partition projection, Athena workgroup |
| 6 | [services/analyst-api/src/queries.ts](services/analyst-api/src/queries.ts) | The metric catalog: clients never send SQL |
| 7 | [services/analyst-api/src/athena.ts](services/analyst-api/src/athena.ts) | Polling with backoff, timeouts, and `StopQueryExecution` |
| 8 | [infra/lib/stacks/platform-stack.ts](infra/lib/stacks/platform-stack.ts) | EKS, Pod Identity, namespace, Argo CD |
| 9 | [infra/lib/gitops.ts](infra/lib/gitops.ts) | The two AppProjects and the root Application |
| 10 | [charts/analyst-api/templates/deployment.yaml](charts/analyst-api/templates/deployment.yaml) | Pod hardening |
| 11 | [deploy/envs/](deploy/envs/) | Per-environment values and Argo CD Applications |
| 12 | [docs/adr/](docs/adr/) | The reason behind each decision |

## Repository layout

| Path | Role |
|---|---|
| `packages/event-contract` | Zod schemas for events, batches, and lake columns. Shared by ingest, analyst-api, and infra. |
| `packages/client-sdk` | Reference client: validates events, keeps a bounded queue, retries with jittered backoff. |
| `services/ingest` | Lambda that serves `POST /v1/events` and `POST /v1/events/batch`, packs records, and writes them to Firehose. |
| `services/analyst-api` | Fastify API on EKS that queries Athena through the metric catalog. |
| `infra` | CDK TypeScript app with four stacks: `network`, `data`, `ingest`, `platform`. |
| `charts/analyst-api` | Helm chart for analyst-api. |
| `deploy/envs/<stage>` | Helm values and Argo CD Applications per environment. |
| `policies/kyverno` | ClusterPolicies that check manifests in the cluster, in `Audit` mode. |
| `.github/workflows` | CI (`ci.yml`) runs on pull requests and on pushes to `main`. The deploy workflow (`infra-deploy.yml`) is manual only and has not been used. |
| `docs` | `architecture.md`, `adr/` (14 decisions), `runbooks/` (ingest 5xx, analyst-api overload and 502/504, token, Argo rollback). |

## Getting started

**Requirements:**

- Node 22.23.5 (pinned in `.nvmrc`). `engines` accepts `>=22.12.0`, but Node 22.11 fails with a `require(esm)` error from `cookie@2` when running the Fastify tests.
- pnpm 12.5.1 (pinned in the `packageManager` field of `package.json`).
- `make`. `helm` and the `helm-unittest` plugin are only needed for `make helm-lint`.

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
| `make check` | Everything CI runs: lint, typecheck, test, synth |
| `make clean` | Removes `dist` and `cdk.out`, keeps `node_modules` |

### Synth without credentials

`pnpm --filter @mel/infra exec cdk synth -c stage=sandbox` runs with no AWS credentials, including when the shared credentials and config files point to `/dev/null` (checked with `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE`). `dev` synthesizes when the AWS environment variables are unset. `prod` also synthesizes without credentials, after the repo guard and the interface endpoint security group were fixed (see the table below).

## Verification status

Verified on 2026-12-10. Unless marked "on CI", results come from a local run on Node 22.23.5.

| Item | Result | How it was checked | Next action |
|---|---|---|---|
| Lint (Biome, 87 files) | Pass | `pnpm lint` | None |
| Strict typecheck | Pass, 0 errors | `pnpm typecheck` | None |
| Unit and infra tests | Pass: 344 tests | `pnpm test`: event-contract 31, client-sdk 39, ingest 61, analyst-api 95, infra 118 | None |
| Coverage | Meets thresholds | Event-contract: lines 100, branches 95.83, functions 100. Client-sdk: lines 100, branches 100, functions 100. Ingest: lines 100, branches 100, functions 96.77. Analyst-api: lines 100, branches 93.66, functions 95.12. Infra lib: 100/100/100/100. | Raise branch and function coverage in analyst-api (`athena.ts` branches at 87%) and branch coverage in `reconcile.ts`. Thresholds still pass. |
| `make check` | Pass, exit 0 | Lint, typecheck, test, synth | None |
| CDK synth sandbox, no credentials | Pass | `cdk synth` with `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` set to `/dev/null`, IMDS disabled | None |
| CDK synth dev | Pass | `cdk synth -c stage=dev`, AWS environment variables unset | None |
| CDK synth prod | Pass, no credentials, no remaining cdk-nag errors | Synth first failed for two reasons: the guard rejected the placeholder repo URL, and cdk-nag EC23 could not evaluate the interface endpoint security group because it used a CIDR token. The repo URL is now real, and the security group uses the literal CIDR from config (covered by a regression test). | None for synth. Deploying still needs `ACCOUNT_ID` and the items in "Before real use". |
| cdk-nag gate | Pass, no cross-stack warnings left | `defaultCrossStackReferences: strong` set in `cdk.json` | None |
| Dockerfile dependency layer | Pass (simulated) | Copied the Dockerfile's manifest layout, `pnpm install --frozen-lockfile` exit 0 | Run `docker build` where a Docker daemon is available |
| analyst-api smoke test on the built output | Pass (run before formatting and the `ShutdownTarget` type change) | Health, readiness, bad parameters, SIGTERM | Re-run after the next change |
| `helm lint`, `helm unittest`, `helm template` per environment | Pass on CI, not run on this machine | CI job `helm lint, unit tests, render per environment`, run [48488383077](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/runs/48488383077). Helm 3.22.2 is pinned because Helm 4 cannot install helm-unittest v1.3.0. This machine has no helm, and binary downloads were blocked in this session. New tests: token read from a Secret, 60 s grace period. | None. Run `make helm-lint` on a machine with helm to re-check locally. |
| Kyverno policies (`kyverno apply`) | **Not run** | No Kyverno CLI here, and downloads were blocked for the same reason. | The static test `infra/test/policies.test.ts` checks anchor structure. Runtime behavior is not verified. |
| Lambda runtime `NODEJS_26_X` | Supported per AWS's GA announcement (November 2026). The enum exists in CDK 2.278.0. | Searched AWS docs and blogs. The general runtime page still says "public preview", so the sources conflict. The GA announcement was taken as correct. | Check the Lambda console or the runtime page once an account is available |
| helm-unittest install on CI | Pass on CI | Pinned to `v1.3.0`, run with Helm 3.22.2. Run 48488383077 installed it. The first run failed because Helm 4 rejects the plugin (commits `32a3991` and `dcc3d9e`). | None |
| `kubeconform` on rendered manifests | Pass on CI | CI job `validate rendered manifests against Kubernetes schemas`, run 48488383077. CI uses `-kubernetes-version 1.34.12` because the `kubernetes-json-schema` repo has no 1.36 schema yet (checked 2026-12-10). kubeconform `v0.8.0` is the latest release. | None |
| `docker build` of the analyst-api image | Pass on CI, not pushed | CI job `build analyst-api image (no push)`, run 48488383077. Not run on this machine, which has no Docker daemon. | None |
| Dependency audit | Pass on CI | `pnpm audit --audit-level high` first failed on two critical advisories in `tinypool`, pulled in by vitest. `tinypool >=2.1.2` is now pinned in `pnpm-workspace.yaml`. Local and CI both show no high or critical findings. Seven moderate advisories remain. They are reported but do not fail the build. | Review the seven moderate advisories when there is time |
| Deploy to AWS: Athena reading JSON `map<string,string>`, Firehose dynamic partitioning, `RecordDeAggregation` and `AppendDelimiterToRecord` on a real stream (checked against AWS docs, not run), SNS alarms with a real recipient, CloudWatch publishing to a CMK-encrypted topic, the Athena DML quota of the prod account (the review said 20, AWS docs I checked say 100), `ANALYST_API_TOKEN` from a Secret in the cluster, whether reserved concurrency of 100 executions is available without being dedicated, `PutRecordBatch` on a real Firehose, Pod Identity in a real cluster (including with `automountServiceAccountToken: false`, since the AWS docs do not say whether the projected Pod Identity token is affected), the Pod Identity agent when egress is blocked by a NetworkPolicy, Argo CD applying the AppProjects | **Not verified** | No deploy, as requested | Only when a deploy is decided |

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
| 5 | No Karpenter, AWS Load Balancer Controller, Kyverno `verifyImages`, Iceberg, or DR yet. | [architecture.md](docs/architecture.md#6-trade-offs-and-limitations) | Out of scope for this learning repo |
| 6 | Authentication is one shared token: every client with the token can read every app. There is no per-app authorization and no automatic rotation. | [ADR 0011](docs/adr/0011-analyst-api-bearer-token.md) | When several teams call the API, move to per-client tokens or OIDC |
| 7 | No image scanning (Trivy) in CI. There is no verified action ref to pin by SHA. `pnpm audit` is in place. | [ci.yml](.github/workflows/ci.yml) | Add it once an action can be pinned by a verified SHA |
| 8 | The lake is still JSON. The conditions for moving to Parquet/Iceberg and how cross-stack references are kept are recorded, but not measured with real data. | [ADR 0012](docs/adr/0012-lake-format-and-stack-coupling-triggers.md) | Measure against the triggers in ADR 0012 |
| 9 | CPU-based HPA is a weak signal for a service that waits on Athena. CPU stays low while queries pile up. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md), [prod values](deploy/envs/prod/analyst-api.values.yaml) | Measure the rate of 503 `busy` responses, then add a custom metric. Keep the CPU HPA until then. |
| 10 | The account's Athena DML quota is unconfirmed. If it is 20, 10 pods × 2 queries would use up the quota and block ETL and the console. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Read the prod Service Quotas before deploying, then set `maxConcurrency` or `maxReplicas` to match |
| 11 | The WAF only counts the four body rules and the SQLi rule, so matching payloads still reach Lambda. Lambda validates the schema but does not filter content. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Read the WAF count metrics for two weeks of real traffic, then decide whether to block |
| 12 | Intelligent-Tiering monitoring is billed per object, and Firehose creates many small files. Not yet checked against the price list. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md), [data-stack.ts](infra/lib/stacks/data-stack.ts) | Count objects per day, check the S3 price list, then confirm the choice |
| 13 | The client SDK is a reference implementation and is not wired into a real app. The queue is in memory only, so unsent events are lost when the app closes. | [client-sdk](packages/client-sdk/src/queue.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Integrate into one real app, then decide on durable queue storage |
| 14 | The `findLoss` reconciliation is a pure function. There is no source of accepted counts per app and day, and no daily job. | [reconcile.ts](packages/event-contract/src/reconcile.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Have ingest emit accepted counts per app and day, then write the reconciliation job |
| 15 | The alarm email is optional, and no address is set. The recipient must confirm the AWS link before receiving alerts. | [ingest-stack.ts](infra/lib/stacks/ingest-stack.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Set `alarmEmail` for the stage that needs it, then confirm the link |
| 16 | The WAF threshold of 2000 requests per 5 minutes per IP has not been measured on real traffic. NAT or carrier networks can put many valid users behind one IP, and they would get 429 and clients would pause sending. | [ingest-stack.ts](infra/lib/stacks/ingest-stack.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | After deploy, read the count of 429 responses in the WAF metrics, then tune `wafRateLimitPer5Min` from the data |

## Before real use

- **`ACCOUNT_ID`** in `deploy/envs/*/analyst-api.values.yaml` (the ECR URL). There is no real account yet.
- **GitOps repo URL** is already the real URL, `https://github.com/congtran18/aws-mobile-event-lakehouse.git`, set as `GITOPS_REPO_URL` in [infra/lib/config.ts](infra/lib/config.ts). The `prod` stage refuses to synthesize if this URL still contains `CHANGE-ME` or is not an HTTPS GitHub URL. If you fork the repo, change the URL in `config.ts` and in every `deploy/envs/*/*.application.yaml` file.
- **GitHub environments and IAM roles** for the `infra-deploy.yml` workflow, following the instructions at the top of that file.

## Default decisions in use

The user delegated technical decisions to the author of this code. Each decision has its own ADR. This section lists only the defaults that apply to the whole project:

| Decision | Default | Reason | Reverse it when |
|---|---|---|---|
| Architecture | Hybrid: serverless for ingest and the lake, EKS for analyst-api | Ingest needs no cluster, and the query API needs a long-running service | The whole system needs to run on EKS |
| IaC | CDK TypeScript | Same language as the app | The team has standardized on Terraform |
| Region | `ap-southeast-1` | Chosen by the author. No requirement about user location or data residency yet. | A different region is required |
| Runtime environment | Local only | Learning project, no deploy | A deploy is decided |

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

**Runbooks** (what to do during an incident):

- [ingest 5xx](docs/runbooks/ingest-5xx.md)
- [analyst-api overload, 502/504](docs/runbooks/analyst-api-overload.md)
- [analyst-api token](docs/runbooks/analyst-api-token.md)
- [Argo CD rollback](docs/runbooks/argo-rollback.md)

## License

No license has been chosen yet, so the code is not licensed for reuse. Ask before reusing it beyond reading it.
