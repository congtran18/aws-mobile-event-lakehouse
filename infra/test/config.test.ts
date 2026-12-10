import { describe, expect, it } from 'vitest';
import { assertDeployableRepoUrl, getConfig, parseStage, stageSettings } from '../lib/config.js';

describe('stage configuration', () => {
  it('rejects unknown stages with a message that lists the valid ones', () => {
    expect(() => parseStage('staging')).toThrow(/expected one of sandbox, dev, prod/);
  });

  it('accepts the GitOps repo this stage deploys from, so prod synthesizes', () => {
    expect(() =>
      assertDeployableRepoUrl(stageSettings('prod').platform.gitops.repoUrl),
    ).not.toThrow();
    expect(() => getConfig('prod')).not.toThrow();
  });

  it('refuses the CHANGE-ME placeholder for prod', () => {
    expect(() =>
      assertDeployableRepoUrl('https://github.com/CHANGE-ME/aws-mobile-event-lakehouse.git'),
    ).toThrow(/prod requires a real gitops.repoUrl/);
  });

  it('refuses a GitOps URL that is not an HTTPS GitHub repo', () => {
    expect(() => assertDeployableRepoUrl('git@github.com:owner/repo.git')).toThrow(
      /prod requires a real gitops.repoUrl/,
    );
    expect(() => assertDeployableRepoUrl('https://gitlab.com/owner/repo.git')).toThrow(
      /prod requires a real gitops.repoUrl/,
    );
  });

  it('scales NAT and interface endpoints with the stage', () => {
    expect(stageSettings('sandbox').network.natGateways).toBe(1);
    expect(stageSettings('dev').network.natGateways).toBe(1);
    expect(stageSettings('prod').network.natGateways).toBe(3);
    expect(stageSettings('prod').network.interfaceEndpoints).toBe(true);
    expect(stageSettings('sandbox').network.interfaceEndpoints).toBe(false);
  });

  it('keeps prod data after stack deletion and lets sandbox be torn down', () => {
    expect(stageSettings('prod').data.retainData).toBe(true);
    expect(stageSettings('sandbox').data.retainData).toBe(false);
  });

  it('caps ingest concurrency per stage, with prod allowed the most', () => {
    const cap = (s: string) => stageSettings(parseStage(s)).ingest.reservedConcurrency;
    expect(cap('sandbox')).toBeGreaterThan(0);
    expect(cap('dev')).toBeGreaterThan(cap('sandbox'));
    expect(cap('prod')).toBeGreaterThan(cap('dev'));
  });

  it('gives each stage its own non-overlapping VPC CIDR', () => {
    const cidrs = ['sandbox', 'dev', 'prod'].map(
      (s) => stageSettings(parseStage(s)).network.vpcCidr,
    );
    expect(new Set(cidrs).size).toBe(3);
  });
});
