# ADR 0010: Two AppProjects in Argo CD and the scope of the root Application

- **Status:** Accepted (2026-12-09). Already applied in code. Not yet verified on a real cluster.
- **Date:** 2026-12-09

## Context

Kyverno needs cluster-scoped CRDs (`ClusterPolicy`) and the `kyverno` namespace. analyst-api only needs the `analytics` namespace. If both go into a single AppProject, installing Kyverno would require granting cluster-scoped permissions to every Application in that project, including analyst-api. That goes against the principle of least privilege.

The root Application must also not read `analyst-api.values.yaml` as a manifest. Without a `directory.include` restriction, Argo CD will try to parse the values file.

## Decision

1. **Project `platform`** (for analyst-api):
   - `sourceRepos`: the GitOps repo only.
   - `destinations`: the `analytics` and `argocd` namespaces.
   - No `clusterResourceWhitelist`. analyst-api cannot create cluster-scoped resources.
2. **Project `cluster-addons`** (for Kyverno and policies):
   - `sourceRepos`: the GitOps repo and Kyverno's Helm repo.
   - `destinations`: the `kyverno` namespace.
   - `clusterResourceWhitelist`: `*/*`. This is a broad permission, so only the Kyverno and policy Applications may use this project.
3. **The root Application** reads `deploy/envs/<stage>` with `directory.include: '*.application.yaml'`. Order: Kyverno at sync-wave 0, policies at wave 1.
4. **`CreateNamespace=true`** on the Kyverno Application, so the namespace exists before the chart is installed.
5. **`prune: false` at the root**, `selfHeal: true`. Deleting an Application file from git does not delete the workload it runs.

Code: [gitops.ts](../../infra/lib/gitops.ts), [platform-stack.ts](../../infra/lib/stacks/platform-stack.ts). Tests: [gitops-projects.test.ts](../../infra/test/gitops-projects.test.ts), [gitops-consistency.test.ts](../../infra/test/gitops-consistency.test.ts).

## Alternatives considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| One AppProject with broad permissions | Fewer objects | analyst-api gets cluster-scoped permissions. Violates least privilege. | Not chosen |
| Two AppProjects (chosen) | Broad permissions limited to addons | One more object to review | Keep |
| A separate Argo CD instance for addons | Full isolation | One more control plane to operate | Reconsider when the number of addons grows |

## Consequences

- `cluster-addons` has `*/*` permission. Every change to `kyverno.application.yaml` and `policies.application.yaml` needs careful review. Add a repo to this project's `sourceRepos` only when it is truly needed.
- With `prune: false` at the root, a deleted Application file leaves an orphaned Application in the cluster. It must be deleted by hand. See the [rollback runbook](../runbooks/argo-rollback.md).
- `gitops-projects.test.ts` checks that the AppProject and root Application configuration synthesizes correctly. `gitops-consistency.test.ts` checks that the YAML in `deploy/envs` matches the CDK config (repo URL, path, sync policy). No test checks whether Argo CD actually enforces these permissions on a live cluster.
