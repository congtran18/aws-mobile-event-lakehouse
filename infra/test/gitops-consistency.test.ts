import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { STAGES, type Stage, stageSettings } from '../lib/config.js';
import { ANALYST_SERVICE_ACCOUNT, ANALYTICS_NAMESPACE } from '../lib/constants.js';

/**
 * The CDK stacks, the Helm chart, and the Argo CD applications describe the
 * same system in three languages. Nothing in the toolchain checks that they
 * agree, so these tests do. A mismatch fails CI, not a 3 a.m. deploy.
 */

const repoRoot = new URL('../../', import.meta.url);
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, repoRoot)), 'utf8');

type Manifest = {
  kind: string;
  metadata: { name: string };
  spec: {
    project?: string;
    destination?: { namespace?: string };
    sources?: { repoURL: string; ref?: string; helm?: { valueFiles?: string[] } }[];
    source?: { repoURL: string; path?: string };
    syncPolicy?: { automated?: unknown };
  };
};

const applicationFor = (stage: Stage) =>
  parse(read(`deploy/envs/${stage}/analyst-api.application.yaml`)) as Manifest;

const valuesFor = (stage: Stage) =>
  parse(read(`deploy/envs/${stage}/analyst-api.values.yaml`)) as {
    config: { athenaWorkgroup: string; athenaDatabase: string; athenaCuratedDatabase: string };
    networkPolicy: { allowedCidrs: string[] };
  };

describe.each(STAGES)('GitOps wiring for %s', (stage) => {
  const config = stageSettings(stage);

  it('points the Helm values at the Athena names the data stack creates', () => {
    const values = valuesFor(stage);
    // data-stack.ts: workgroup is `${prefix}-analytics`, database is `${prefix}_lake` with dashes turned to underscores.
    expect(values.config.athenaWorkgroup).toBe(`mel-${stage}-analytics`);
    expect(values.config.athenaDatabase).toBe(`mel_${stage}_lake`);
    expect(values.config.athenaCuratedDatabase).toBe(`mel_${stage}_curated`);
  });

  it('allows ingress only from this environment VPC', () => {
    expect(valuesFor(stage).networkPolicy.allowedCidrs).toEqual([config.network.vpcCidr]);
  });

  it('deploys analyst-api into the namespace that Pod Security and Pod Identity expect', () => {
    expect(applicationFor(stage).spec.destination?.namespace).toBe(ANALYTICS_NAMESPACE);
  });

  it('uses the same Git repository in Argo CD as the CDK config', () => {
    const app = applicationFor(stage);
    const repos = (app.spec.sources ?? []).map((s) => s.repoURL);
    expect(repos.length).toBeGreaterThan(0);
    for (const repo of repos) {
      expect(repo).toBe(config.platform.gitops.repoUrl);
    }
  });

  it('reads values from the repo through the $values reference', () => {
    const [chart, values] = applicationFor(stage).spec.sources ?? [];
    expect(chart?.helm?.valueFiles).toEqual([
      `$values/deploy/envs/${stage}/analyst-api.values.yaml`,
    ]);
    expect(values?.ref).toBe('values');
  });

  it('has a root Application path that contains this environment directory', () => {
    // platform-stack.ts sets the root app path to deploy/envs/<stage>. That path must exist and hold the apps.
    expect(existsSync(fileURLToPath(new URL(`deploy/envs/${stage}/`, repoRoot)))).toBe(true);
  });

  it('auto-syncs only non-prod environments', () => {
    const automated = applicationFor(stage).spec.syncPolicy?.automated;
    if (stage === 'prod') {
      expect(automated).toBeUndefined();
    } else {
      expect(automated).toBeDefined();
    }
  });
});

describe('Helm chart matches the platform', () => {
  it('uses the service account name that the Pod Identity association binds to', () => {
    const values = parse(read('charts/analyst-api/values.yaml')) as {
      serviceAccount: { name: string };
    };
    expect(values.serviceAccount.name).toBe(ANALYST_SERVICE_ACCOUNT);
  });

  it('requires a Kubernetes version at or above the cluster version in config', () => {
    const chart = parse(read('charts/analyst-api/Chart.yaml')) as { kubeVersion: string };
    const clusterVersion = stageSettings('sandbox').platform.kubernetesVersion.version;
    expect(chart.kubeVersion).toBe(`>=${clusterVersion}.0-0`);
  });

  it('keeps every committed YAML file parseable', () => {
    const files = [
      'deploy/envs/sandbox/analyst-api.application.yaml',
      'deploy/envs/sandbox/kyverno.application.yaml',
      'deploy/envs/sandbox/policies.application.yaml',
      'policies/kyverno/require-image-tag.yaml',
      'policies/kyverno/require-requests-and-memory-limit.yaml',
      'policies/kyverno/restrict-image-registries.yaml',
    ];
    for (const file of files) {
      const docs = parseAllDocuments(read(file));
      expect(
        docs.every((doc) => doc.errors.length === 0),
        file,
      ).toBe(true);
    }
  });
});

describe('Kyverno rollout', () => {
  it('starts policies in Audit mode, so a rollout never blocks a deploy by surprise', () => {
    for (const file of [
      'policies/kyverno/require-image-tag.yaml',
      'policies/kyverno/require-requests-and-memory-limit.yaml',
      'policies/kyverno/restrict-image-registries.yaml',
    ]) {
      const doc = parse(read(file)) as {
        spec: { rules: { validate: { failureAction: string } }[] };
      };
      for (const rule of doc.spec.rules) {
        expect(rule.validate.failureAction, file).toBe('Audit');
      }
    }
  });

  it('installs Kyverno before its policies (sync waves 0 then 1)', () => {
    const engine = parse(read('deploy/envs/sandbox/kyverno.application.yaml')) as {
      metadata: { annotations: Record<string, string> };
    };
    const policies = parse(read('deploy/envs/sandbox/policies.application.yaml')) as {
      metadata: { annotations: Record<string, string> };
    };
    const wave = (m: { metadata: { annotations: Record<string, string> } }) =>
      Number(m.metadata.annotations['argocd.argoproj.io/sync-wave']);
    expect(wave(engine)).toBeLessThan(wave(policies));
  });
});
