# ADR 0004: EKS Pod Identity instead of IRSA

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

analyst-api needs to read from Athena, Glue, and the S3 lake. The pod needs AWS credentials without carrying secrets in the image or a ConfigMap.

## Decision

Use EKS Pod Identity:

- The `eks-pod-identity-agent` addon is installed in the cluster.
- A `CfnPodIdentityAssociation` links the `analytics` namespace and the `analyst-api` service account to the analyst role.
- The role's trust policy lets `pods.eks.amazonaws.com` perform `sts:AssumeRole` and `sts:TagSession`. Checked against the AWS documentation in an earlier session.

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| IRSA (OIDC provider) | Mature ecosystem, lots of documentation | The OIDC provider must be managed for the cluster. The trust policy is tied to the issuer URL. | Not chosen for a new repo |
| Pod Identity (chosen) | Simpler trust policy, not tied to an OIDC URL, less work when changing clusters | Needs the agent addon. The Kubernetes version must support it. | Keep |
| Access keys in a Secret | Easy to do | Violates the rule of no long-lived credentials | Never |

## Consequences

- The chart turns off service account token automount (`automountServiceAccountToken: false`). This hardening is independent of choosing Pod Identity: the pod does not need to call the Kubernetes API.
- Not yet verified on a real cluster: whether the association gets created and whether the credentials are issued correctly. This is one of the unverified items in the [README](../../README.md#verification-status).
