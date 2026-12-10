# ADR 0012: Conditions for moving to Parquet/Iceberg and how stacks stay linked

- **Status:** Accepted (proposed by the author of this code, not yet confirmed by the user)
- **Date:** 2026-12-10

## Context

Two questions came out of an external review:

1. The lake is currently JSON lines. When should it move to Parquet or Iceberg?
2. `PlatformStack` reads the public fields of `DataStack` directly (bucket, key, workgroup name). CloudFormation creates cross-stack exports, so the source stack cannot change or delete an export that is still in use. Should this be split with SSM parameters instead?

The repo has no production data yet. Every number below is a threshold proposed by the author of this code. None of them has been measured on real data.

## Decision

### Lake format

Keep JSON lines until one of the triggers below fires. When switching, use Firehose record format conversion to Parquet first. Use Iceberg only if the schema changes often or rows need to be deleted individually.

| Trigger | Proposed threshold | How to measure |
|---|---|---|
| Scan cost | Average bytes scanned for `daily_active_users` exceeds 10% of `bytesScannedCutoffPerQuery` for 2 consecutive weeks | Athena metrics per workgroup |
| Lake size | Exceeds 1 TB under `events/` | S3 Storage Lens or the `BucketSizeBytes` metric |
| Stable schema | No column changes for 60 days | Change history of `lake.ts` |
| Per-user deletion | A requirement to delete data for individual users | Business requirement. This is the trigger for Iceberg. |

### Cross-stack reference

Keep the cross-stack references as they are. Reasons:

- `cdk deploy --all` deploys in dependency order. CloudFormation refuses a change that deletes an export another stack still uses. This is a safety check. Switching to SSM parameters would lose that check, since SSM has no equivalent constraint.
- `cdk.json` already sets `defaultCrossStackReferences: strong`, so CDK reports clearly when a new dependency is created.
- Switching to SSM becomes worthwhile when each stack has to deploy independently, or when a stack lives in another repo. Right now all four stacks live in one repo and deploy in one run.

Revisit this decision when either condition holds: the `platform` stack needs to deploy separately, on a different cadence from `data`, or `data` needs to be managed by a different repo.

## Alternatives considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| Current JSON lines | Simple, easy to debug, no job needed | Athena scans more bytes | Keep, watch the triggers |
| Parquet via record format conversion | Fewer bytes scanned | Needs a fixed schema. Schema changes are hard. | Switch when the cost or size trigger fires |
| Iceberg | Schema evolution, row-level deletes, compaction | Adds many operational components | Only when the per-user deletion trigger fires |
| Cross-stack reference (chosen) | CloudFormation blocks breaking changes | Forces a shared deploy order | Keep |
| SSM parameter | Each stack deploys independently | Loses CloudFormation's check when an export changes | Switch when the conditions above are met |

## Consequences

- The thresholds are estimates. Before switching formats, measure on real data and update this ADR.
- Switching to Parquet changes both the Glue table and the Firehose processor. It is a risky change and needs a planned migration.
- The cost figures in this ADR have not been checked against the AWS price list. Re-check the current pricing before using them to set a budget.
