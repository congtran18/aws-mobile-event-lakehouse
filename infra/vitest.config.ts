import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      // Only code we wrote. bin/ is a three-line entry point, and cdk.out holds generated CDK provider assets.
      include: ['lib/**/*.ts'],
      thresholds: { lines: 95, functions: 95, branches: 85, statements: 95 },
    },
  },
});
