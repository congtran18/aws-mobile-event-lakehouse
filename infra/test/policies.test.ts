import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * Structural checks on the Kyverno ClusterPolicies in policies/kyverno. They run
 * without a cluster. Kyverno only validates Pods, so a rule that checks
 * `spec.containers` alone lets an init container skip the policy. These tests
 * keep every pod-level rule covering init containers too.
 */

const policiesDir = fileURLToPath(new URL('../../policies/kyverno/', import.meta.url));

type Rule = {
  name: string;
  match?: unknown;
  exclude?: { any?: { resources?: { namespaces?: string[] } }[] };
  validate?: { failureAction?: string; pattern?: { spec?: Record<string, unknown> } };
};

/** Namespaces that run platform controllers. Workload rules must skip them. */
const PLATFORM_NAMESPACES = ['kube-system', 'argocd', 'kyverno'];

type ClusterPolicy = { apiVersion: string; kind: string; spec: { rules: Rule[] } };

const policies = readdirSync(policiesDir)
  .filter((file) => file.endsWith('.yaml'))
  .map((file) => ({
    file,
    doc: parse(readFileSync(join(policiesDir, file), 'utf8')) as ClusterPolicy,
  }));

/** Every rule that validates a pod-level pattern, across all policies. */
const podRules = policies.flatMap(({ file, doc }) =>
  doc.spec.rules
    .filter((rule) => rule.validate?.pattern?.spec !== undefined)
    .map((rule) => ({ file, rule, spec: rule.validate?.pattern?.spec ?? {} })),
);

describe('Kyverno policies', () => {
  it('ships at least one policy, each a ClusterPolicy with rules', () => {
    expect(policies.length).toBeGreaterThan(0);
    for (const { file, doc } of policies) {
      expect(doc.kind, file).toBe('ClusterPolicy');
      expect(doc.spec.rules.length, file).toBeGreaterThan(0);
    }
  });

  it('runs every rule in Audit mode, so nothing blocks a deploy before the rollout is reviewed', () => {
    for (const { file, doc } of policies) {
      for (const rule of doc.spec.rules) {
        expect(rule.validate?.failureAction, `${file} ${rule.name}`).toBe('Audit');
      }
    }
  });

  it('covers init containers in every pod-level rule', () => {
    expect(podRules.length).toBeGreaterThan(0);
    for (const { file, rule, spec } of podRules) {
      if ('containers' in spec) {
        expect(spec, `${file} ${rule.name}`).toHaveProperty('=(initContainers)');
      }
    }
  });

  it('excludes platform namespaces from every rule, so audit reports cover app pods only', () => {
    for (const { file, doc } of policies) {
      for (const rule of doc.spec.rules) {
        const excluded = rule.exclude?.any?.flatMap((entry) => entry.resources?.namespaces ?? []);
        expect(excluded, `${file} ${rule.name}`).toEqual(
          expect.arrayContaining(PLATFORM_NAMESPACES),
        );
      }
    }
  });

  it('covers ephemeral containers in every rule that checks the image', () => {
    const imageRules = podRules.filter(({ spec }) => JSON.stringify(spec).includes('"image"'));
    expect(imageRules.length).toBeGreaterThan(0);
    for (const { file, rule, spec } of imageRules) {
      expect(spec, `${file} ${rule.name}`).toHaveProperty('=(ephemeralContainers)');
    }
  });
});
