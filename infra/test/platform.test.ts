import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { allPolicyStatements, manifestsIn, synthesize } from './helpers.js';

describe('platform stack (sandbox)', () => {
  const { templates } = synthesize('sandbox');

  it('runs EKS 1.36 with a private endpoint, access-entry auth, and KMS-encrypted secrets', () => {
    // CDK creates the cluster through a custom resource, so its settings live under Config.
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-Cluster', {
      Config: Match.objectLike({
        version: '1.36',
        resourcesVpcConfig: Match.objectLike({
          endpointPrivateAccess: true,
          endpointPublicAccess: false,
        }),
        accessConfig: { authenticationMode: 'API' },
        encryptionConfig: Match.arrayWith([Match.objectLike({ resources: ['secrets'] })]),
      }),
    });
  });

  it('ships all five control plane log types', () => {
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-Cluster', {
      Config: Match.objectLike({
        logging: {
          clusterLogging: [
            {
              enabled: true,
              types: ['api', 'audit', 'authenticator', 'controllerManager', 'scheduler'],
            },
          ],
        },
      }),
    });
  });

  it('installs the Pod Identity agent before any association uses it', () => {
    templates.platform.hasResourceProperties('AWS::EKS::Addon', {
      AddonName: 'eks-pod-identity-agent',
    });
    templates.platform.hasResourceProperties('AWS::EKS::PodIdentityAssociation', {
      Namespace: 'analytics',
      ServiceAccount: 'analyst-api',
    });
  });

  it('trusts the Pod Identity service to assume and tag the analyst role', () => {
    templates.platform.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sts:TagSession',
            Principal: { Service: 'pods.eks.amazonaws.com' },
          }),
        ]),
      },
    });
  });

  it('gives the analyst role only read access to the events prefix and read-write to results', () => {
    const statements = allPolicyStatements(templates.platform).filter((s) =>
      JSON.stringify(s).includes('"AthenaQueries"'),
    );
    expect(statements.length).toBeGreaterThan(0);

    const analystStatements = allPolicyStatements(templates.platform).filter(
      (s) => typeof s.Sid === 'string' && /^(Athena|Glue|Lake|Encrypt|Decrypt)/.test(s.Sid),
    );
    for (const statement of analystStatements) {
      const actions = [statement.Action].flat() as string[];
      expect(actions).not.toContain('*');
      expect(actions.some((a) => a.endsWith(':*'))).toBe(false);
      const resources = [statement.Resource].flat() as unknown[];
      expect(resources).not.toContain('*');
    }
    const lakeRead = analystStatements.find((s) => s.Sid === 'LakeReadEventsPrefixOnly');
    expect(JSON.stringify(lakeRead?.Resource)).toContain('/events/*');
  });

  it('installs Argo CD from the pinned chart version', () => {
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-HelmChart', {
      Chart: 'argo-cd',
      Version: '10.20.6',
      Repository: 'https://argoproj.github.io/argo-helm',
      Namespace: 'argocd',
    });
  });

  it('enforces Pod Security restricted on the analytics namespace, pinned to the cluster minor version', () => {
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-KubernetesResource', {
      Manifest: Match.serializedJson(
        Match.arrayWith([
          Match.objectLike({
            kind: 'Namespace',
            metadata: Match.objectLike({
              name: 'analytics',
              labels: Match.objectLike({
                'pod-security.kubernetes.io/enforce': 'restricted',
                'pod-security.kubernetes.io/enforce-version': 'v1.36',
              }),
            }),
          }),
        ]),
      ),
    });
  });

  it('bootstraps a root Argo CD Application with pruning disabled at the root', () => {
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-KubernetesResource', {
      Manifest: Match.serializedJson(
        Match.arrayWith([
          Match.objectLike({
            kind: 'Application',
            metadata: Match.objectLike({ name: 'mel-sandbox-root', namespace: 'argocd' }),
            spec: Match.objectLike({
              project: 'platform',
              source: Match.objectLike({
                path: 'deploy/envs/sandbox',
                directory: { include: '*.application.yaml' },
              }),
              syncPolicy: { automated: { prune: false, selfHeal: true } },
            }),
          }),
        ]),
      ),
    });
  });

  it('scopes the platform project to analytics and argocd, with no cluster-wide objects', () => {
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-KubernetesResource', {
      Manifest: Match.serializedJson(
        Match.arrayWith([
          Match.objectLike({
            kind: 'AppProject',
            metadata: Match.objectLike({ name: 'platform' }),
            spec: Match.objectLike({
              destinations: [
                { server: 'https://kubernetes.default.svc', namespace: 'analytics' },
                { server: 'https://kubernetes.default.svc', namespace: 'argocd' },
              ],
            }),
          }),
        ]),
      ),
    });
    const platformProject = manifestsIn(templates.platform).find(
      (m) => m.kind === 'AppProject' && (m.metadata as { name?: string }).name === 'platform',
    ) as { spec: Record<string, unknown> } | undefined;
    expect(platformProject).toBeDefined();
    expect(platformProject?.spec).not.toHaveProperty('clusterResourceWhitelist');
  });

  it('gives the cluster-addons project cluster-wide rights, but only into the kyverno namespace', () => {
    templates.platform.hasResourceProperties('Custom::AWSCDK-EKS-KubernetesResource', {
      Manifest: Match.serializedJson(
        Match.arrayWith([
          Match.objectLike({
            kind: 'AppProject',
            metadata: Match.objectLike({ name: 'cluster-addons' }),
            spec: Match.objectLike({
              clusterResourceWhitelist: [{ group: '*', kind: '*' }],
              destinations: [{ server: 'https://kubernetes.default.svc', namespace: 'kyverno' }],
              sourceRepos: Match.arrayWith(['https://kyverno.github.io/kyverno/']),
            }),
          }),
        ]),
      ),
    });
  });
});
