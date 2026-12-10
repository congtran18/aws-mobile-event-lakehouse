# Runbook: analyst-api returns 503 busy, 502, or 504

> **Status:** Expected procedure. Not yet run on a cluster, because the repo has not been deployed. The `kubectl` commands and metric names must be verified on a real cluster before use.

## Background: what each status means

| Status | Source | Meaning | Action |
|---|---|---|---|
| 503 `busy`, `retry-after: 1` | `ConcurrencyLimit` in the pod | The pod is already running `ATHENA_MAX_CONCURRENCY` queries. The request is rejected right away and never reaches Athena | Check how often it happens. If it persists, increase replicas or concurrency (see step 3) |
| 504 `query_timeout` | `AthenaQueryRunner` | The query ran longer than `ATHENA_TIMEOUT_MS` (30 s). The runner has already called `StopQueryExecution` | Check whether the query is slow because of large data or because of Athena |
| 502 `query_failed` | `AthenaQueryRunner` | Athena reports `FAILED` or `CANCELLED`, or an API call failed or was aborted after 5 s | Read the logs for the state or SDK error name. Logs do not contain the SQL |

A log line `athena query may still run after its timeout` means `StopQueryExecution` failed. The query may still be running and scanning data. Handle this case right away.

## 1. Confirm whether this is overload

The 503 `busy` branch does not write its own log line, so an overloaded service does not log one line per rejected request. Count them from the Fastify access log (`res.statusCode` equal to 503), or from the load balancer metric once it is available. A few scattered occurrences are normal, because each query takes a few seconds and queries can overlap. A high rate that persists is real overload.

Check the current pod count and limits:

```bash
kubectl -n analytics get deploy analyst-api
kubectl -n analytics get hpa analyst-api
kubectl -n analytics get deploy analyst-api -o jsonpath='{.spec.template.spec.containers[0].env}'
```

## 2. Check the Athena quota before increasing anything

Total concurrent queries from the service equals `number of pods × ATHENA_MAX_CONCURRENCY`. The account's DML quota is shared with ETL and console users. If the quota is already at its limit, adding pods only increases the number of `FAILED` queries and does nothing else.

Check the quota in Service Quotas for ap-southeast-1 (Athena section, DML queries). Compare it with the figure in [ADR 0013](../adr/0013-time-budgets-concurrency-waf-and-alarm-key.md).

## 3. Make controlled changes

Change only `deploy/envs/<stage>/analyst-api.values.yaml`, then let Argo CD apply it through a PR. Do not edit the cluster directly.

- Raise `config.maxConcurrency` if the quota still has room and Athena does not report `FAILED` because of missing resources.
- Raise `autoscaling.maxReplicas` only after confirming that `maxReplicas × maxConcurrency` stays within the quota.
- Do not raise both at the same time, so you can tell which change had an effect.

## 4. When you see "may still run after its timeout"

1. Get the query ID from the log (the `queryExecutionId` field).
2. In the Athena console, open the query history and check that query's status.
3. If it is still `RUNNING`, stop it in the console or with `aws athena stop-query-execution --query-execution-id <id>`.
4. Record how many times this happened. If it repeats, the cause is usually a slow Athena control plane, and it should be reviewed together with the 5 s budget for each call.

## After handling

- Record the cause and the counts of 503, 502, and 504 for that period in the ticket.
- If the cause was quota, update the [README](../../README.md) to say whether the Athena quota has been confirmed.
- If this is the first occurrence, check whether a custom metric for 503 `busy` is needed ([ADR 0013](../adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) already lists this as a to-do).
