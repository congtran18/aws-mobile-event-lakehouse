import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Floors for the code that carries logic. Raise them when coverage rises. Do not lower them to pass.
      thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 },
    },
  },
});
