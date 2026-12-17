import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  ATHENA_WORKGROUP: 'mel-sandbox-analytics',
  ATHENA_DATABASE: 'mel_sandbox_lake',
  ATHENA_CURATED_DATABASE: 'mel_sandbox_curated',
  ANALYST_API_TOKEN: 'k'.repeat(40),
};

describe('loadConfig', () => {
  it('requires the curated database, so the Gold metrics always have a target', () => {
    const { ATHENA_CURATED_DATABASE: _omitted, ...withoutCurated } = base;
    expect(() => loadConfig(withoutCurated)).toThrow(
      'invalid configuration: ATHENA_CURATED_DATABASE',
    );
  });

  it('rejects a curated database name that could smuggle SQL into the template', () => {
    expect(() => loadConfig({ ...base, ATHENA_CURATED_DATABASE: 'curated; DROP TABLE x' })).toThrow(
      /ATHENA_CURATED_DATABASE/,
    );
  });

  it('accepts the workgroup name the CDK data stack produces, including hyphens', () => {
    const config = loadConfig(base);
    expect(config.ATHENA_WORKGROUP).toBe('mel-sandbox-analytics');
  });

  it('applies defaults for port and timeout', () => {
    const config = loadConfig(base);
    expect(config.PORT).toBe(8080);
    expect(config.ATHENA_TIMEOUT_MS).toBe(30_000);
  });

  it('defaults the per-pod Athena concurrency cap to 2', () => {
    expect(loadConfig(base).ATHENA_MAX_CONCURRENCY).toBe(2);
  });

  it.each(['0', '17', '2.5'])('rejects an Athena concurrency cap of %s', (value) => {
    expect(() => loadConfig({ ...base, ATHENA_MAX_CONCURRENCY: value })).toThrow(
      /ATHENA_MAX_CONCURRENCY/,
    );
  });

  it('rejects a database name that could smuggle SQL into the template', () => {
    expect(() => loadConfig({ ...base, ATHENA_DATABASE: 'lake; DROP TABLE x' })).toThrow(
      /ATHENA_DATABASE/,
    );
  });

  it('names the failing variable and never echoes its value', () => {
    expect(() => loadConfig({ ...base, ATHENA_WORKGROUP: 'bad name!' })).toThrow(
      'invalid configuration: ATHENA_WORKGROUP',
    );
  });

  it('refuses to start without the API token, so no deployment runs unauthenticated', () => {
    const { ANALYST_API_TOKEN: _omitted, ...withoutToken } = base;
    expect(() => loadConfig(withoutToken)).toThrow('invalid configuration: ANALYST_API_TOKEN');
  });

  it('refuses a token shorter than 32 characters, and never prints it', () => {
    const short = 'short-secret';
    const error = (() => {
      try {
        loadConfig({ ...base, ANALYST_API_TOKEN: short });
        return '';
      } catch (e) {
        return String(e);
      }
    })();
    expect(error).toContain('ANALYST_API_TOKEN');
    expect(error).not.toContain(short);
  });

  it('accepts an optional previous token for zero-downtime rotation and rejects weak ones', () => {
    const prev = 'p'.repeat(40);
    expect(
      loadConfig({ ...base, ANALYST_API_PREVIOUS_TOKEN: prev }).ANALYST_API_PREVIOUS_TOKEN,
    ).toBe(prev);
    expect(() => loadConfig({ ...base, ANALYST_API_PREVIOUS_TOKEN: 'too-short' })).toThrow(
      /ANALYST_API_PREVIOUS_TOKEN/,
    );
  });

  it('applies default cache TTLs and parses optional per-app scoped tokens', () => {
    const config = loadConfig(base);
    expect(config.CACHE_CURATED_TTL_MS).toBe(300_000);
    expect(config.CACHE_LAKE_TTL_MS).toBe(30_000);

    const appToken = 's'.repeat(40);
    const withApps = loadConfig({
      ...base,
      ANALYST_API_APP_TOKENS: JSON.stringify({ ios_shop: appToken }),
    });
    expect(withApps.ANALYST_API_APP_TOKENS).toEqual({ ios_shop: appToken });

    expect(() => loadConfig({ ...base, ANALYST_API_APP_TOKENS: '{not-json' })).toThrow(
      /ANALYST_API_APP_TOKENS/,
    );
    expect(() =>
      loadConfig({ ...base, ANALYST_API_APP_TOKENS: JSON.stringify({ ios_shop: 'short' }) }),
    ).toThrow(/ANALYST_API_APP_TOKENS/);
  });
});
