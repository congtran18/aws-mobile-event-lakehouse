# ADR 0007: cdk-nag as a blocking gate at synth time

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

Security misconfigurations such as an unencrypted bucket, an IAM wildcard, or an API without validation usually surface only after deployment. They need to be blocked before real resources exist.

## Decision

- cdk-nag v3 runs as a validation plugin through `cdk.Validations.of(app).addPlugins(...)` with the `AwsSolutions` rule pack.
- A finding without an acknowledgement makes `app.synth()` throw.
- Every acknowledgement must have an `id` and a `reason`, written right at the related construct.
- [compliance.test.ts](../../infra/test/compliance.test.ts) synthesizes the entire sandbox. If the test fails, CI fails.

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| No static checks | No time spent | Errors surface at deploy time, or never surface | Not chosen |
| Checkov or tfsec on templates | Independent of CDK | Reads CloudFormation after synth, hard to map back to constructs | Not chosen |
| cdk-nag during synth (chosen) | Runs at synth time, acknowledgements sit next to the code | Synth is a few seconds slower | Keep |

## Consequences

- Acknowledgements need careful review. Each one is a security decision with its reason written down. Examples: the AWS managed policy for EKS, the X-Ray IAM wildcard, and the public API for ingest.
- The test gate needs a longer timeout than the default. A full synth takes several seconds and can exceed 5 seconds when runs execute in parallel. The test sets 60 seconds.
- The gate does not replace review. It only catches errors that the rule pack knows about.
