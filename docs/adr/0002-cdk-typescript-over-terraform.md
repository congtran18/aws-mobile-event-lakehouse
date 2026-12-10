# ADR 0002: CDK TypeScript instead of Terraform

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

The repo already has application code in TypeScript. Infra needs the same toolchain (pnpm, Biome, Vitest) and must be testable with ordinary code.

## Decision

Use AWS CDK v2 written in TypeScript. Each stack is a class. Tests use `aws-cdk-lib/assertions` and `Template.fromStack`. The security gate uses cdk-nag (see [ADR 0007](0007-cdk-nag-as-synth-gate.md)).

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| Terraform (HCL) | Large ecosystem, clear state, common across many teams | A second language, harder to test, modules must be managed by hand | Consider it if the team already uses Terraform |
| CDK TypeScript (chosen) | Same language as the app, tests run with Vitest, type-checkable | Synth must run before the diff is known, CloudFormation is the backend | Keep |
| Pulumi | A real programming language, multi-cloud | Adds a vendor and a state backend | Not chosen |

## Consequences

- `infra/tsconfig.json` turns off `exactOptionalPropertyTypes`, an exception to `tsconfig.base.json`. Verified (2026-12-09): enabling this flag for infra produces 4 TS2375 errors in `app-builder.ts`, `data-stack.ts` (2 places), and `ingest-stack.ts`. Every error comes from a concrete CDK class (`Vpc`, `Bucket`, `RestApi`) that cannot be assigned to the interfaces `IVpc`, `IBucket`, `IRestApi`. They can be fixed by adding `| undefined` at the declaration sites, but this has not been done because it is out of scope.
- Synth does not call any AWS API in the current code. Verified (2026-12-09): `cdk synth -c stage=sandbox` exits 0 with AWS environment variables unset, `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` pointing to `/dev/null`, and IMDS disabled. `dev` also synthesizes. `prod` intentionally fails until `repoUrl` is no longer a placeholder. This confirms that CI can run synth without credentials.
