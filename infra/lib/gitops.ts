import { ANALYTICS_NAMESPACE, ARGOCD_NAMESPACE, KYVERNO_NAMESPACE } from './constants.js';

/**
 * Argo CD objects that CDK creates once, as plain data. Kept free of CDK types
 * so tests can check the permissions directly.
 *
 * Two AppProjects split the permissions:
 *  - `platform` runs namespaced workloads in `analytics`. It cannot create
 *    cluster-wide objects, and it cannot deploy outside `analytics` and `argocd`.
 *  - `cluster-addons` runs Kyverno. Kyverno ships CRDs, ClusterRoles, and
 *    ClusterPolicies, which are cluster-scoped, so this project allows them, but
 *    only into the `kyverno` namespace and only from the Kyverno chart repo.
 */

export const PLATFORM_PROJECT = 'platform';
export const CLUSTER_ADDONS_PROJECT = 'cluster-addons';
export const IN_CLUSTER_SERVER = 'https://kubernetes.default.svc';
export const KYVERNO_CHART_REPO = 'https://kyverno.github.io/kyverno/';
export const ARGOCD_CHART_REPO = 'https://argoproj.github.io/argo-helm';

/** Glob for the child Application files. Plain values files in the same folder are not manifests. */
export const APPLICATION_FILE_GLOB = '*.application.yaml';

export function platformProjectSpec(repoUrl: string) {
  return {
    description: 'Namespaced workloads from this repository, plus Application objects in argocd.',
    sourceRepos: [repoUrl],
    destinations: [
      { server: IN_CLUSTER_SERVER, namespace: ANALYTICS_NAMESPACE },
      { server: IN_CLUSTER_SERVER, namespace: ARGOCD_NAMESPACE },
    ],
    // No clusterResourceWhitelist: Argo CD denies cluster-scoped objects by default.
  };
}

export function clusterAddonsProjectSpec(repoUrl: string) {
  return {
    description: 'Kyverno engine and its ClusterPolicies. Only the kyverno namespace.',
    sourceRepos: [repoUrl, KYVERNO_CHART_REPO],
    destinations: [{ server: IN_CLUSTER_SERVER, namespace: KYVERNO_NAMESPACE }],
    clusterResourceWhitelist: [{ group: '*', kind: '*' }],
  };
}

export interface RootApplicationInput {
  readonly name: string;
  readonly stage: string;
  readonly repoUrl: string;
  readonly targetRevision: string;
}

/**
 * The root Application points at deploy/envs/<stage>. It reads only the
 * Application files there, so the values file beside them is not treated as a
 * Kubernetes manifest. Pruning is off at the root: removing a file from Git must
 * not cascade into deleting production apps.
 */
export function rootApplicationSpec(input: RootApplicationInput) {
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: {
      name: input.name,
      namespace: ARGOCD_NAMESPACE,
      finalizers: ['resources-finalizer.argocd.argoproj.io'],
    },
    spec: {
      project: PLATFORM_PROJECT,
      source: {
        repoURL: input.repoUrl,
        targetRevision: input.targetRevision,
        path: `deploy/envs/${input.stage}`,
        directory: { include: APPLICATION_FILE_GLOB },
      },
      destination: { server: IN_CLUSTER_SERVER, namespace: ARGOCD_NAMESPACE },
      syncPolicy: { automated: { prune: false, selfHeal: true } },
    },
  };
}
