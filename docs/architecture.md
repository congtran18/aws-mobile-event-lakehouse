# Architecture

This document describes the system architecture as implemented across `packages/`, `services/`, `infra/`, `jobs/`, `dbt/`, `dags/`, and `charts/`. The reasoning behind each decision is recorded in [docs/adr/](adr/).

## 1. Data flow

```mermaid
flowchart LR
  app[Mobile app] -->|POST /v1/events<br/>POST /v1/events/batch| apigw[API Gateway REST]
  apigw --> waf[WAFv2: managed rules + rate limit per IP]
  waf --> lambda[Lambda ingest<br/>arm64, Node 26]
  lambda -->|PutRecordBatch| fh[Firehose<br/>split records, partition by app_id]
  fh -->|events/app_id=…/dt=…/| s3[(S3 lake<br/>JSON lines, SSE-KMS)]
  fh -.->|delivery error| errs[(S3 errors/)]
  s3 --- glue[Glue catalog<br/>partition projection]
  analyst[analyst-api<br/>Fastify on EKS] -->|StartQueryExecution| athena[Athena workgroup<br/>bytes-scanned cutoff]
  athena --> glue
  athena --> s3
  athena -->|results| results[(S3 results<br/>SSE-KMS)]
  analyst -->|GET /v1/apps/:id/metrics/:metric| client[Internal client]
```

There are two separate branches:

- **Ingest (serverless):** there are no servers to operate. Lambda validates, enriches, and packs events, then calls `PutRecordBatch`, even for a single event. Firehose splits records that contain multiple JSON lines before partitioning. Nothing writes directly to S3.
- **Query (EKS):** a long-running API. Every query goes through the metric catalog in [queries.ts](../services/analyst-api/src/queries.ts). Clients do not send SQL.

## 2. Components

| Component | Role | Code |
|---|---|---|
| Event contract | Shared Zod schema. `strictObject`, `schema_version` is the literal `1`, with a 16 KiB limit and 50 properties. A batch holds at most 100 events. | [event.ts](../packages/event-contract/src/event.ts) |
| Lake schema | Column and partition list for the lake table. Glue and analyst-api both read from here. | [lake.ts](../packages/event-contract/src/lake.ts) |
| Ingest handler | Routes `POST /v1/events` (one event) and `POST /v1/events/batch` (up to 100 events). Supports `Content-Encoding: gzip` with uncompressed size caps, validates, adds `received_at` and `ingest_version` on the server, maps errors to HTTP. | [handler.ts](../services/ingest/src/handler.ts) |
| Record packing | Packs JSON lines into records of at most 900 KiB (below the 1000 KiB limit). Groups records for `PutRecordBatch`: at most 500 records and 4 MiB per call. | [records.ts](../services/ingest/src/records.ts), [limits.ts](../services/ingest/src/limits.ts) |
| Sink | `EventSink` interface, with a Firehose implementation. Only rejected records are resent, at most 3 times, with the pause doubling starting from 100 ms. When retries run out, it throws `SinkWriteError`. | [sink.ts](../services/ingest/src/sink.ts) |
| Firehose | Processes in this order: `RecordDeAggregation` (JSON), `MetadataExtraction` (JQ extracts `app_id`), `AppendDelimiterToRecord`. Dynamic partitioning by `app_id`, prefix by `dt`, SSE-KMS, GZIP. Without the record-splitting step, the written data is corrupted. | [data-stack.ts](../infra/lib/stacks/data-stack.ts) |
| Glue table | Partition projection: `app_id` is injected, `dt` is a date. No crawler needed. A malformed JSON line becomes NULL (`ignore.malformed.json`) and does not break the query. Columns come from `LAKE_COLUMNS`. | [data-stack.ts](../infra/lib/stacks/data-stack.ts), [lake.ts](../packages/event-contract/src/lake.ts) |
| Metric catalog | Seven metrics. Two read the Bronze lake (`ATHENA_DATABASE`) for near-real-time queries: `daily_active_users` and `event_counts`. Five read the Iceberg Gold marts (`ATHENA_CURATED_DATABASE`): `curated_daily_active_users`, `curated_event_counts`, `curated_monetization`, `curated_version_health`, and `cohort_retention`. Each has a hard `LIMIT` and accepts values only through bind parameters. | [queries.ts](../services/analyst-api/src/queries.ts) |
| Athena runner | Starts the query, then polls with backoff that doubles from 250 ms, capped at 2 s. Calls `StopQueryExecution` when the deadline passes. Parameters are wrapped as SQL literals (single quotes, with `'` becoming `''`), because Athena substitutes `?` with SQL expressions. SDK errors are wrapped in a named error without the SQL. If `StopQueryExecution` fails, the failure is reported through `onStopFailure` instead of being swallowed. | [athena.ts](../services/analyst-api/src/athena.ts) |
| Client SDK (reference) | Checks events against the contract and the 16 KiB limit, uses a bounded queue, and keeps `event_id` unchanged across retries. Retries 408, 429, 5xx, network errors, and timeouts with jittered backoff, and respects `Retry-After`. When retries run out, the event stays in the queue. On a 413 or 422, it splits the batch in half to isolate the bad event, and only drops an event that is rejected on its own. Other 4xx responses drop the whole batch and report it. The queue is in-memory only. | [client-sdk](../packages/client-sdk/src/queue.ts) |
| Reconciliation | `findLoss` compares the accepted count with the count in the lake, per app and per day. It only reports shortfalls above 0.1%. Extra rows in the lake caused by retries do not count as loss. The caller must pass `landed` as `COUNT(DISTINCT event_id)`. No scheduled job exists yet. | [reconcile.ts](../packages/event-contract/src/reconcile.ts) |
| analyst-api | Fastify. `/healthz` and `/readyz` need no token. Metric routes require `Authorization: Bearer` (global secret with dual-token rotation, or per-app scoped tokens via `ANALYST_API_APP_TOKENS`) and fail closed ([ADR 0011](adr/0011-analyst-api-bearer-token.md)). Bounded TTL + singleflight cache serves repeated hits without spending Athena concurrency slots (`x-cache: HIT \| MISS \| COALESCED`). Exceeding `ATHENA_MAX_CONCURRENCY` (default 2 per pod) returns 503 `busy` with `retry-after: 1`, with no queueing ([ADR 0013](adr/0013-time-budgets-concurrency-waf-and-alarm-key.md)). | [app.ts](../services/analyst-api/src/app.ts), [cache.ts](../services/analyst-api/src/cache.ts) |
| EKS platform | Private cluster endpoint, Kubernetes 1.36, system nodegroup, Pod Identity. | [platform-stack.ts](../infra/lib/stacks/platform-stack.ts) |
| Helm chart | Deployment hardening, HPA, PDB, NetworkPolicy, Service. Ingress is off by default. Grace period 60 s. The token comes from a Secret via `secretKeyRef`. NetworkPolicy allows egress for DNS, HTTPS to AWS except IMDS, and the Pod Identity agent at `169.254.170.23:80`. | [charts/analyst-api](../charts/analyst-api/) |
| Argo CD | Pull-based GitOps. The root Application points to `deploy/envs/<stage>`. Two AppProjects: `platform` for analyst-api, `cluster-addons` for Kyverno. | [deploy/envs](../deploy/envs/), [gitops.ts](../infra/lib/gitops.ts) |
| Kyverno | Policies run in `Audit` mode: tags must not be `latest`, requests and limits must be set, and only ECR registries are allowed. Applies to `initContainers`, and to `ephemeralContainers` when checking images. | [policies/kyverno](../policies/kyverno/) |
| Alarms | Four CloudWatch alarms: Lambda `Errors`, Lambda `Throttles`, API `5XXError`, Firehose `DeliveryToS3.Success`. They publish to an SNS topic encrypted with a dedicated CMK (`IngestAlarmKey`), and only CloudWatch in this account can publish. An email subscriber is added if the stage sets `alarmEmail` (none by default). See [ADR 0013](adr/0013-time-budgets-concurrency-waf-and-alarm-key.md). | [ingest-stack.ts](../infra/lib/stacks/ingest-stack.ts) |

## 3. Security boundaries

| Boundary | Control | Verification |
|---|---|---|
| Internet → API | WAF managed rules (four body rules set to count only: `SizeRestrictions_BODY`, because a 100-event batch exceeds 8 KB, plus `CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`; the SQLi rule `AWSManagedRulesSQLiRuleSet` is in count mode, see ADR 0014), per-IP rate limit returning 429 instead of the default 403, API Gateway throttling, request validator | Has CDK config test |
| Lambda → Firehose | Role grants only `firehose:PutRecordBatch` | Has IAM test |
| Firehose → S3 | Role can write only to the `events/*` and `errors/*` prefixes, TLS required through the bucket policy | Has IAM test |
| Athena → lake | Workgroup is required, cutoff by bytes scanned, results encrypted with SSE-KMS | Has config test |
| Pod → AWS | Pod Identity, analyst role only reads the event/curated prefixes and writes results | Trust policy unit test in `platform.test.ts` |
| Client → analyst-api | Bearer token from a Kubernetes Secret, compared in constant time, fails closed. No per-app authorization: any client with the token can read every app. | Auth & timing tests in `app.test.ts` |
| Pod → pod | NetworkPolicy, allows only permitted CIDRs. Helm fails if the list is empty. | `helm-unittest` (`networkpolicy_test.yaml`) & `kubeconform` |
| Pod spec | PSA `restricted`, non-root UID 10001, read-only rootfs, drop ALL, SA token not mounted | `helm-unittest` (`deployment_test.yaml`) & `kubeconform` |
| Deploy gate | cdk-nag `AwsSolutions` runs as a validation plugin. A finding without an acknowledgement makes `cdk synth` fail. | Ran, exit 0. Sandbox synth needs no credentials. Verified with a config file pointing to `/dev/null`. |

## 4. GitOps flow

```mermaid
flowchart TD
  cdk[CDK synth/deploy<br/>mel-&lt;stage&gt;-platform] --> argo[Argo CD inside the cluster]
  argo --> root[Root Application<br/>path: deploy/envs/&lt;stage&gt;<br/>include: *.application.yaml<br/>prune: false]
  root --> kyv[kyverno-&lt;stage&gt;<br/>project cluster-addons<br/>sync-wave 0]
  root --> pol[policies-&lt;stage&gt;<br/>project cluster-addons<br/>sync-wave 1]
  root --> api[analyst-api-&lt;stage&gt;<br/>project platform<br/>multi-source: chart + $values]
  api --> chart[charts/analyst-api]
  api --> vals[deploy/envs/&lt;stage&gt;/analyst-api.values.yaml]
```

- **Sandbox and dev:** Applications sync automatically, with `prune` and `selfHeal` on.
- **Prod:** `analyst-api`, Kyverno, and policies all sync manually. An operator checks the diff in the Argo CD UI before clicking sync.
- **Root Application:** `automated` with `prune: false`. This means adding or editing an Application file applies automatically, but deleting the file does not delete the running Application. Only files matching `*.application.yaml` are read, so values files are not treated as manifests.
- **Two AppProjects:** `platform` only has the `analytics` and `argocd` namespaces, with no cluster-scoped permissions. `cluster-addons` has `*/*` permissions and is only for Kyverno and policies. Details in [ADR 0010](adr/0010-gitops-appprojects-and-root-scope.md).
- **Order:** Kyverno (wave 0) installs first and policies (wave 1) after, because Kyverno's CRDs must exist before ClusterPolicy can be applied. Kyverno sets `CreateNamespace=true` so it creates the `kyverno` namespace itself.

## 5. Failure mode

| Situation | Behavior | Where |
|---|---|---|
| Event fails schema | 422, returns the field path and code, but not the offending value. For a batch, the whole batch is rejected and the path has the form `events.<i>.<field>`. | handler |
| Body too large | 413 | handler |
| Firehose throttles or fails | 503 with `retry-after: 5`. The sink resends rejected records at most 3 times. The whole write has a 10 s budget: when the budget runs out, it stops early so Lambda does not hit its 15 s limit. If it still fails, the whole batch is unconfirmed, and client retries can create duplicates. | handler, sink |
| Firehose cannot deliver a record | Written to `errors/` in S3, not silently lost | data-stack |
| Lambda missing `FIREHOSE_STREAM_NAME` | Fails at cold start, does not run with incomplete config | index.ts |
| Athena exceeds the deadline | `StopQueryExecution`, returns 504 | athena, app |
| Athena stop fails after the deadline | Logs `athena query may still run after its timeout` with the query id | server |
| One Athena API call hangs for more than 5 s (`callTimeoutMs`) | The call is aborted. If it was a poll, the runner calls `StopQueryExecution` and returns 502 `query_failed` | athena |
| analyst-api has no free concurrency slots | 503 `busy` with `retry-after: 1`, Athena is not called | app, limiter |
| Lambda runs over 15 s | Lambda is stopped, API Gateway returns 5xx. The `Errors` alarm fires. | ingest-stack |
| Lambda exceeds its reserved concurrency | Requests are throttled. The `Throttles` alarm fires. | ingest-stack |
| Athena query fails | 502. The error message does not include SQL. | athena, app |
| Unexpected error in analyst-api | 500, logged at error level, no details returned to the client | app |
| Pod receives SIGTERM | Server shuts down gracefully, `preStop` sleeps so the LB removes the pod from the endpoints | server, chart |
| analyst-api rollout | `maxUnavailable: 0`, the prod PDB keeps at least 2 of 3 pods | chart |

## 6. Trade-offs and limitations

- **At-least-once:** Firehose and client retries can create duplicate events. The lake does not deduplicate on write. `event_counts` deduplicates at query time with `COUNT(DISTINCT event_id)`. See [ADR 0008](adr/0008-downstream-dedupe-and-partition-time.md).
- **Batch retry:** `PutRecordBatch` can write partially. The sink only resends rejected records, so internal retries do not rewrite records that already succeeded. However, a 503 returned to the client still causes the client to retry the whole batch, so duplicates can still happen. See [ADR 0009](adr/0009-batch-endpoint-and-record-packing.md).
- **Partition by arrival time:** `dt` comes from Firehose, not from `occurred_at`. A late event lands in the partition for the day it arrives. This decision is kept per [ADR 0008](adr/0008-downstream-dedupe-and-partition-time.md).
- **Bronze JSON layer:** Easy to inspect and schema-flexible at ingest, while downstream Silver/Gold Iceberg ZSTD Parquet tables handle compacted analytical reads ([ADR 0005](adr/0005-json-lake-before-iceberg.md), [ADR 0015](adr/0015-production-medallion-iceberg-dbt-airflow.md)).
- **Planned platform extensions:** Karpenter autoscaling, AWS Load Balancer Controller for internal ALB ingress, Kyverno `verifyImages` supply-chain signatures, cross-region DR / RPO-RTO runbooks, and user-level data erasure across Bronze/Quarantine/Silver/Gold. See [ADR 0012](adr/0012-lake-format-and-stack-coupling-triggers.md) for format migration triggers.
