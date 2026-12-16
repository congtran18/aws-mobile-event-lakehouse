# ADR 0011: Authenticate analyst-api with a bearer token from a Kubernetes Secret

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

analyst-api is a `ClusterIP` Service with no ingress. The NetworkPolicy only lets traffic in from the VPC CIDR, so any pod in the VPC could otherwise read any app through the API. Pod Identity grants AWS credentials to analyst-api itself and does not check who calls it. Therefore, an explicit API authentication mechanism is required.

## Decision

1. Every metric route requires `Authorization: Bearer <token>`. `/healthz` and `/readyz` do not, because kubelet calls them and has no credentials.
2. The token is the `ANALYST_API_TOKEN` environment variable, pulled from a Kubernetes Secret via `secretKeyRef`. The token is not in values and not in git.
3. `loadConfig` requires a token of at least 32 characters. If it is missing or too short, the pod does not start. The error message names the variable only and never prints the value.
4. The comparison uses SHA-256 digests and `timingSafeEqual`. Both digests are always 32 bytes, so the comparison time does not reveal the token length.
5. Fail closed: every non-probe route requires a token, including paths that do not exist. The 401 response includes `www-authenticate: Bearer` and never echoes the token.

Runbook for creating and rotating the token: [analyst-api-token.md](../runbooks/analyst-api-token.md).

## Alternatives considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| A. No authentication, NetworkPolicy only (previous state) | No secret needed | Every pod in the VPC can read every app | Rejected |
| B. Shared bearer token (chosen) | Simple, no dependency on the ALB controller, testable in the repo | One secret for all clients. Rotation needs a pod restart. No per-app authorization. | Accept for the stage with one calling team |
| C. OIDC or Cognito via ALB | Per-person identity, automatic expiry | Needs the AWS Load Balancer Controller, which the repo does not install. Adds many components. | Consider when an internal ingress exists |
| D. SigV4 (IAM) | No static secret, per-role identity | Clients need an AWS role. Suits AWS services, not many internal clients. | Consider if the clients are AWS services |

## Consequences

- **No per-app authorization.** Anyone with the token can read every `app_id`. This is a known limitation, documented in [architecture.md](../architecture.md) under the security boundaries section.
- **Rotating the token requires a restart.** The environment variable is read only at startup. The runbook describes a rollout restart.
- **The token sits in an environment variable.** Anyone who can `exec` into the pod or read Secrets in the `analytics` namespace can get the token. Access is controlled by cluster RBAC.
- **The repo does not create the Secret.** The pod will not run if the Secret does not exist. This is intentional, because the token must not be committed.
- **Verification.** Unit tests in `app.test.ts` and `config.test.ts` confirm token validation, constant-time comparison, and fail-closed behavior.
