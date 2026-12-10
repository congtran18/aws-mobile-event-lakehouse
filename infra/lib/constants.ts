/**
 * Names that must match across CDK, Helm, and Argo CD. A test in `infra/test`
 * reads the chart values and fails if they drift apart.
 */
export const ANALYTICS_NAMESPACE = 'analytics';
export const ANALYST_SERVICE_ACCOUNT = 'analyst-api';
export const ARGOCD_NAMESPACE = 'argocd';
/** Created by Argo CD on first sync (`CreateNamespace=true`), not by CDK. */
export const KYVERNO_NAMESPACE = 'kyverno';
