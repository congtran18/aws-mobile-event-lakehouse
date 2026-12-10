import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The runtime image ships `dist` plus production dependencies only (see the Dockerfile).
 * `@mel/event-contract` is a devDependency and exports TypeScript source. A runtime import of
 * it would crash the container at start. Type-only imports are erased at build time, so
 * they stay allowed. This test keeps the boundary from drifting.
 */
const srcDir = fileURLToPath(new URL('../src/', import.meta.url));

/** An import that is not `import type`, with its from-clause naming the contract package. */
const RUNTIME_IMPORT_OF_CONTRACT = /^import\s+(?!type\s)[^;]*from\s+['"]@mel\/event-contract['"]/m;

describe('runtime boundary', () => {
  const sources = readdirSync(srcDir)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file, text: readFileSync(join(srcDir, file), 'utf8') }));

  it('reads at least one source file, so the check below is not vacuous', () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  it('imports @mel/event-contract only as types in the service source', () => {
    for (const { file, text } of sources) {
      expect(RUNTIME_IMPORT_OF_CONTRACT.test(text), file).toBe(false);
    }
  });
});
