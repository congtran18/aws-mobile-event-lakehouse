import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';
import { buildPlatform } from '../lib/app-builder.js';

/**
 * The gate. Synthesizing the whole app runs cdk-nag as a validation plugin.
 * Any finding without a written acknowledgement makes `app.synth()` throw.
 * This test fails the same way `cdk synth` does, so CI blocks the change.
 */
describe('security baseline (cdk-nag AwsSolutions)', () => {
  // Full synth with cdk-nag takes several seconds; the 5s default flaked under parallel runs.
  const SYNTH_TIMEOUT_MS = 60_000;

  it(
    'synthesizes sandbox with zero unacknowledged findings',
    () => {
      const app = new cdk.App({ outdir: mkdtempSync(join(tmpdir(), 'mel-nag-')) });
      buildPlatform(app, 'sandbox');
      expect(() => app.synth()).not.toThrow();
    },
    SYNTH_TIMEOUT_MS,
  );
});
