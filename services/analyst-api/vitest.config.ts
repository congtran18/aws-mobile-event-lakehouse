import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // server.ts is the process entry point: it only wires real clients and listens. It has no
      // logic to test; its parts (shutdown, config, app) are covered on their own.
      exclude: ['src/server.ts'],
      // Floors for the code that carries logic. Raise them when coverage rises. Do not lower them to pass.
      thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 },
    },
  },
});
