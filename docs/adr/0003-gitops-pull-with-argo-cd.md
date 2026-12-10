# ADR 0003: Pull-based GitOps with Argo CD

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

We need a way to get Helm changes onto the cluster without any pipeline holding a kubeconfig. We need to know exactly which commit the cluster is running, and rollback must be a single git operation.

## Decision

- Argo CD runs inside the cluster and is installed by CDK (chart `argo-cd` 10.20.6, version pinned).
- One root Application points to `deploy/envs/<stage>`. The root manages the child Applications: Kyverno, policies, analyst-api.
- Sandbox and dev sync automatically. Prod syncs manually.
- The analyst-api chart and its values live in the same repo. Uses multi-source with `$values`.

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| `helm upgrade` from CI (push) | Simple, easy to understand | CI needs access to the cluster. No desired state is stored. | Not chosen |
| Argo CD pull (chosen) | The cluster pulls from git itself. The desired state lives in git. | One more controller to operate | Keep |
| Flux | Equivalent to Argo in terms of GitOps | Less UI for reviewing diffs | Not chosen |

## Consequences

- Rollback is `git revert` followed by a sync. See the [Argo rollback runbook](../runbooks/argo-rollback.md).
- The root Application has `prune: false`. Deleting an Application file from git does not delete the running workload. This is a deliberate, safe choice.
- Manual prod sync means git and the cluster can drift apart until someone clicks sync. Watch for the OutOfSync status.
