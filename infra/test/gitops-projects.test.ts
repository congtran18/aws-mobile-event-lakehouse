import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { STAGES, stageSettings } from '../lib/config.js';
import { ANALYTICS_NAMESPACE, KYVERNO_NAMESPACE } from '../lib/constants.js';
import {
  APPLICATION_FILE_GLOB,
  CLUSTER_ADDONS_PROJECT,
  clusterAddonsProjectSpec,
  IN_CLUSTER_SERVER,
  KYVERNO_CHART_REPO,
  PLATFORM_PROJECT,
  platformProjectSpec,
  rootApplicationSpec,
} from '../lib/gitops.js';

/**
 * Argo CD refuses an Application whose repo, namespace, or resource kind the
 * project does not allow. Those refusals only show up at sync time, in a cluster.
 * These tests check the same rules against the committed files, so a mismatch
 * fails in CI.
 */

const repoRoot = new URL('../../', import.meta.url);
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, repoRoot)), 'utf8');

interface Application {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  spec: {
    project: string;
    sources?: { repoURL: string }[];
    source?: { repoURL: string };
    destination: { server: string; namespace: string };
    syncPolicy?: { syncOptions?: string[] };
  };
}

interface Project {
  sourceRepos: string[];
  destinations: { server: string; namespace: string }[];
  clusterResourceWhitelist?: { group: string; kind: string }[];
}

const envDir = (stage: string) => fileURLToPath(new URL(`deploy/envs/${stage}/`, repoRoot));
const envFiles = (stage: string) => readdirSync(envDir(stage)).sort();
const applicationFiles = (stage: string) =>
  envFiles(stage).filter((name) => name.endsWith('.application.yaml'));

const projectsFor = (stage: string): Record<string, Project> => {
  const repoUrl = stageSettings(stage as (typeof STAGES)[number]).platform.gitops.repoUrl;
  return {
    [PLATFORM_PROJECT]: platformProjectSpec(repoUrl),
    [CLUSTER_ADDONS_PROJECT]: clusterAddonsProjectSpec(repoUrl),
  };
};

const sourceRepos = (app: Application) =>
  (app.spec.sources ?? (app.spec.source ? [app.spec.source] : [])).map((s) => s.repoURL);

describe.each(STAGES)('Argo CD projects for %s', (stage) => {
  const projects = projectsFor(stage);

  it('has an Application file for every workload, and each one parses', () => {
    expect(applicationFiles(stage).length).toBeGreaterThanOrEqual(3);
    for (const name of envFiles(stage)) {
      const docs = parseAllDocuments(read(`deploy/envs/${stage}/${name}`));
      expect(
        docs.every((doc) => doc.errors.length === 0),
        name,
      ).toBe(true);
    }
  });

  it('points every Application at a project that exists in the bootstrap', () => {
    for (const name of applicationFiles(stage)) {
      const app = parse(read(`deploy/envs/${stage}/${name}`)) as Application;
      expect(Object.keys(projects), name).toContain(app.spec.project);
    }
  });

  it('pulls every source from a repository its project allows', () => {
    for (const name of applicationFiles(stage)) {
      const app = parse(read(`deploy/envs/${stage}/${name}`)) as Application;
      const project = projects[app.spec.project];
      for (const repo of sourceRepos(app)) {
        expect(project?.sourceRepos, `${name} -> ${repo}`).toContain(repo);
      }
    }
  });

  it('deploys only into a namespace its project allows', () => {
    for (const name of applicationFiles(stage)) {
      const app = parse(read(`deploy/envs/${stage}/${name}`)) as Application;
      const allowed = projects[app.spec.project]?.destinations ?? [];
      expect(
        allowed.some(
          (d) =>
            d.server === app.spec.destination.server &&
            d.namespace === app.spec.destination.namespace,
        ),
        name,
      ).toBe(true);
    }
  });

  it('keeps cluster-wide objects in the cluster-addons project only', () => {
    expect(projects[PLATFORM_PROJECT]?.clusterResourceWhitelist).toBeUndefined();
    expect(projects[CLUSTER_ADDONS_PROJECT]?.clusterResourceWhitelist).toEqual([
      { group: '*', kind: '*' },
    ]);
  });

  it('creates the Kyverno namespace on sync, because CDK does not create it', () => {
    const engine = parse(read(`deploy/envs/${stage}/kyverno.application.yaml`)) as Application;
    expect(engine.spec.destination.namespace).toBe(KYVERNO_NAMESPACE);
    expect(engine.spec.syncPolicy?.syncOptions).toContain('CreateNamespace=true');
  });

  it('runs the Kyverno policies in the cluster-addons project', () => {
    const policies = parse(read(`deploy/envs/${stage}/policies.application.yaml`)) as Application;
    expect(policies.spec.project).toBe(CLUSTER_ADDONS_PROJECT);
  });

  it('keeps the analyst workload in the platform project and its analytics namespace', () => {
    const api = parse(read(`deploy/envs/${stage}/analyst-api.application.yaml`)) as Application;
    expect(api.spec.project).toBe(PLATFORM_PROJECT);
    expect(api.spec.destination.namespace).toBe(ANALYTICS_NAMESPACE);
  });
});

describe('root Application file selection', () => {
  it.each(STAGES)('reads only Application files from deploy/envs/%s', (stage) => {
    const root = rootApplicationSpec({
      name: `mel-${stage}-root`,
      stage,
      repoUrl: stageSettings(stage).platform.gitops.repoUrl,
      targetRevision: 'main',
    });
    expect(root.spec.source.directory.include).toBe(APPLICATION_FILE_GLOB);

    // The values file sits next to the Applications. It must not be a manifest for the root.
    const included = envFiles(stage).filter((name) => name.endsWith('.application.yaml'));
    const excluded = envFiles(stage).filter((name) => !name.endsWith('.application.yaml'));
    expect(included.length).toBeGreaterThan(0);
    expect(excluded).toContain('analyst-api.values.yaml');
    for (const name of excluded) {
      expect(
        parse(read(`deploy/envs/${stage}/${name}`)) as { kind?: string },
        name,
      ).not.toMatchObject({
        kind: 'Application',
      });
    }
  });

  it('points the root at the same environment folder it is named for', () => {
    const root = rootApplicationSpec({
      name: 'mel-dev-root',
      stage: 'dev',
      repoUrl: 'https://example.invalid/repo.git',
      targetRevision: 'main',
    });
    expect(root.spec.source.path).toBe('deploy/envs/dev');
    expect(root.spec.project).toBe(PLATFORM_PROJECT);
  });
});

describe('cluster-addons project', () => {
  it('reaches the Kyverno chart repository and nothing outside the kyverno namespace', () => {
    const spec = clusterAddonsProjectSpec('https://example.invalid/repo.git');
    expect(spec.sourceRepos).toContain(KYVERNO_CHART_REPO);
    expect(spec.destinations).toEqual([
      { server: IN_CLUSTER_SERVER, namespace: KYVERNO_NAMESPACE },
    ]);
  });
});
