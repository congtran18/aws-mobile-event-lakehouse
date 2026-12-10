# Runbook: roll back analyst-api through Argo CD

> **Status:** Expected procedure. Not yet rehearsed on a real cluster. The repo has not been deployed.

## Principle

Roll back with `git revert`, not by editing the cluster directly. Reasons:

- Dev and sandbox have `selfHeal: true`. Any manual `kubectl` change gets overwritten by Argo CD back to the state in git.
- Git always reflects what is running, so nobody is surprised on the next sync.
- `argocd app rollback` moves the cluster back to a revision in history, but git still keeps the bad commit. With auto-sync enabled, this operation may be rejected or reverted. This behavior has not been verified in this session, so it is not the primary path.

## Prerequisites

Argo CD reads manifests from the git remote. This repo lives at `https://github.com/congtran18/aws-mobile-event-lakehouse` and is public. The URL is declared in `infra/lib/config.ts` (`GITOPS_REPO_URL`) and in the `deploy/envs/*/*.application.yaml` files. Argo CD can read a public repo without credentials, so no read credential is needed. If the repo is made private again, Argo CD needs a read credential (a deploy key or a GitHub App) declared in the cluster before it can sync.

## Steps

1. **Find the bad commit.**

   ```bash
   git log --oneline -- deploy/envs/<stage>/analyst-api.values.yaml charts/analyst-api
   ```

2. **Revert that commit.** Do not use `git reset` and do not force push.

   ```bash
   git revert <sha>
   git push
   ```

3. **Bring the environment to the correct state.**
   - **Sandbox and dev:** Argo CD syncs automatically after the new commit. Watch it in the UI or with:

     ```bash
     argocd app get analyst-api-<stage>
     ```

   - **Prod:** sync manually. Open the Argo CD UI, review the diff between the reverted revision and the cluster, then click Sync.

4. **Verify.**

   ```bash
   kubectl -n analytics rollout status deploy/analyst-api
   kubectl -n analytics get pods -l app.kubernetes.io/name=analyst-api
   ```

   Call `/readyz` through a port-forward, or from a pod that a NetworkPolicy allows. Expected result: 200.

## Notes for the current configuration

- **Application names** per environment: `analyst-api-<stage>`, `kyverno-<stage>`, `policies-<stage>`. Example: `argocd app get analyst-api-sandbox`.
- **The root Application** only reads files matching `*.application.yaml` (see [ADR 0010](../adr/0010-gitops-appprojects-and-root-scope.md)). Changing `analyst-api.values.yaml` does not create a new Application. The Application reads the values through its own `$values`.
- **Kyverno and policies** live in the `cluster-addons` AppProject, which has cluster-scoped permissions. Roll them back by reverting the commit on `kyverno.application.yaml` or `policies.application.yaml`.
- **Sandbox and dev** have `selfHeal` enabled for `policies-<stage>`, so editing a `ClusterPolicy` with `kubectl` gets overwritten. **Prod** does not auto-sync Kyverno or policies. The revert commit only takes effect after someone clicks Sync.
- **The root Application** has `prune: false`. Deleting an Application file from git does not delete the running workload. To remove it fully, delete it manually and plan the change.
- **Prod analyst-api** does not auto-sync. The revert commit has no effect until someone clicks Sync.
- **Image tag:** rolling back the chart does not change the image if the bad commit only changed the image. Revert the exact commit that changed `image.tag` in that environment's values.

## Stop criteria

- The running pods use the expected image tag.
- `rollout status` reports success.
- Argo CD shows `Synced` and `Healthy`.
