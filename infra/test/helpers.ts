import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildPlatform, type PlatformStacks } from '../lib/app-builder.js';
import type { Stage } from '../lib/config.js';

export interface SynthesizedStage extends PlatformStacks {
  readonly stage: Stage;
  readonly templates: {
    readonly network: Template;
    readonly data: Template;
    readonly ingest: Template;
    readonly platform: Template;
    readonly pipeline: Template;
  };
}

const cache = new Map<Stage, SynthesizedStage>();

/**
 * Builds one stage once per test run. Synthesis bundles Lambda code with
 * esbuild, so repeating it in every test file would be slow for no gain.
 */
export function synthesize(stage: Stage = 'sandbox'): SynthesizedStage {
  const existing = cache.get(stage);
  if (existing) return existing;

  const app = new cdk.App();
  const stacks = buildPlatform(app, stage);
  const built: SynthesizedStage = {
    ...stacks,
    stage,
    templates: {
      network: Template.fromStack(stacks.network),
      data: Template.fromStack(stacks.data),
      ingest: Template.fromStack(stacks.ingest),
      platform: Template.fromStack(stacks.platform),
      pipeline: Template.fromStack(stacks.pipeline),
    },
  };
  cache.set(stage, built);
  return built;
}

/** Every statement of every IAM policy in a template, flattened. */
export function allPolicyStatements(template: Template): Record<string, unknown>[] {
  const policies = template.findResources('AWS::IAM::Policy');
  return Object.values(policies).flatMap((resource) => {
    const statements = (resource as { Properties: { PolicyDocument: { Statement: unknown } } })
      .Properties.PolicyDocument.Statement;
    return Array.isArray(statements) ? (statements as Record<string, unknown>[]) : [];
  });
}

/**
 * Every Kubernetes manifest CDK applies through the EKS custom resource, parsed.
 * Manifests are stored as JSON strings, so tests read the real objects.
 */
export function manifestsIn(template: Template): Record<string, unknown>[] {
  const resources = template.findResources('Custom::AWSCDK-EKS-KubernetesResource');
  return Object.values(resources).flatMap((resource) => {
    const manifest = (resource as { Properties: { Manifest: unknown } }).Properties.Manifest;
    if (typeof manifest !== 'string') return [];
    return JSON.parse(manifest) as Record<string, unknown>[];
  });
}
