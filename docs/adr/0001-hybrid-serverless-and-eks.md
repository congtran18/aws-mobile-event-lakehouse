# ADR 0001: Hybrid architecture, serverless for ingest, EKS for the query API

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

Ingest is a write-heavy path. It needs to scale with app traffic and is almost stateless. The query API is a long-lived service that needs control over rollouts, probes, HPA, and NetworkPolicy. Putting both on one compute type would force one side to accept operational work it does not need.

## Decision

- Ingest: API Gateway REST, WAF, Lambda arm64, Firehose, S3 lake. No servers to patch.
- Query: analyst-api on EKS, Helm chart, Argo CD.
- The two halves connect through S3 and the Glue catalog. There is no synchronous connection between Lambda and the pod.

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| All on EKS | One compute type, one deployment method | Ingest must scale itself and run Kafka or consumers itself | Not chosen |
| All serverless | Least operational work | A long-lived query API is hard to control for rollouts and probes | Not chosen |
| Hybrid (chosen) | Each part uses the right tool | Two deployment models, both must be understood | Keep, if the user confirms |

## Consequences

- The repo contains both the serverless CDK stack and the Helm chart. Readers need to read `infra/` and `charts/` together.
- Any change to the event schema must go through `event-contract`, because both sides depend on it.
