import { join } from 'path';
import dotenv from 'dotenv';
import path from 'node:path';

// Load static config first, then secrets (secrets take precedence via override)
dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
dotenv.config({ path: path.resolve(__dirname, '../../.env.secret'), override: true, quiet: true });

/**
 * Environments the app under test is deployed to.
 * TODO(template): edit to match your project — every key needs `BASE_URL_{KEY}` (and optionally
 * `API_URL_{KEY}`) in `.env`.
 */
export enum Environments {
  QA = 'QA',
  STG = 'STG',
  PROD = 'PROD',
}

const isTruthy = (value: string | undefined): boolean =>
  ['yes', 'true', 'on', '1'].includes((value || '').toLowerCase().trim());

export const fromEnvGetEnvironment = (): Environments => {
  const env: string = (process.env.ENV || 'to be set in .env.secret').toUpperCase().trim();
  if (env in Environments) {
    return Environments[env as keyof typeof Environments];
  }
  throw new Error(`Invalid or missing ENV: "${env}". Expected one of: ${Object.keys(Environments).join(', ')}`);
};

export const fromEnvGetEmail = (): string => (process.env.USER_EMAIL || '').trim();

export const fromEnvGetPassword = (): string => (process.env.USER_PASSWORD || '').trim();

/** `SKIP_AUTH=true` — the app has no login (or tests run logged out): the setup project saves an empty session. */
export const fromEnvGetSkipAuth = (): boolean => isTruthy(process.env.SKIP_AUTH);

export const fromEnvGetBaseUrl = (): string => {
  const environment: string = fromEnvGetEnvironment();
  return (process.env[`BASE_URL_${environment}`] || '').trim();
};

/** API base URL — optional, only needed by the API clients in `src/api/`. Falls back to the base URL. */
export const fromEnvGetApiUrl = (): string => {
  const environment: string = fromEnvGetEnvironment();
  return (process.env[`API_URL_${environment}`] || fromEnvGetBaseUrl()).trim();
};

/** Optional bearer token for the API clients (`API_TOKEN` in `.env.secret` / CI variable). */
export const fromEnvGetApiToken = (): string => (process.env.API_TOKEN || '').trim();

/** Session file written by the setup project and reused by every test (one per environment). */
export const getAuthFilePath = (): string => {
  return join(process.cwd(), `playwright/.auth/user_${fromEnvGetEnvironment()}.json`);
};

/**
 * Name of the cookie whose expiry tells whether the saved session is still valid.
 * TODO(template): set `AUTH_SESSION_COOKIE` to your app's session cookie. When unset, the session
 * file is reused while it is younger than `AUTH_MAX_AGE_MINUTES` (default 60).
 *
 * Only cookies are inspected. An app that keeps its session in localStorage or sessionStorage
 * should leave this unset and rely on the file-age fallback.
 */
export const AUTH_SESSION_COOKIE: string = (process.env.AUTH_SESSION_COOKIE || '').trim();
export const AUTH_MAX_AGE_MINUTES: number = parseInt(process.env.AUTH_MAX_AGE_MINUTES || '60');

export function enumKeyToString(enumObject: Record<string, unknown>, enumValue: unknown): string {
  const keys = Object.keys(enumObject).filter(x => enumObject[x] === enumValue);
  return keys.length > 0 ? keys[0] : '';
}

/** Test asset files (uploads, input data, expected exports). Keep every path to `src/assets/` here — see src/assets/README.md. */
export const AssetFile = {
  // Example (template demo): input data and the expected saved state, compared with compareFiles()
  EXAMPLE_TODOS: path.resolve(__dirname, '../../src/assets/example/todos.json'),
  EXAMPLE_TODOS_EXPECTED: path.resolve(__dirname, '../../src/assets/example/todos-expected.json'),
} as const;

// Slower environments get double the baseline timeouts.
// TODO(template): adjust which environments are "slow".
const IS_SLOW_ENV = fromEnvGetEnvironment() === Environments.PROD;

/** Shared expect/action timeout. Import this in POMs instead of hardcoding durations. */
export const EXPECT_TIMEOUT = (IS_SLOW_ENV ? 30 : 15) * 1_000;
/** Per-test timeout. Use `test.setTimeout(N)` in a test that legitimately needs more. */
export const TEST_TIMEOUT = (IS_SLOW_ENV ? 180 : 90) * 1_000 + 1;

/** Optional proxy for the browser (`USE_PROXY=true` + `PROXY_SERVER`), e.g. a SOCKS5 tunnel to a private env. */
export const BROWSER_PROXY = isTruthy(process.env.USE_PROXY)
  ? { server: process.env.PROXY_SERVER || 'socks5://127.0.0.1:1080' }
  : undefined;

process.env.BASE_URL = fromEnvGetBaseUrl();

if (!process.env.E2E_CONSTANTS_LOGGED) {
  process.env.E2E_CONSTANTS_LOGGED = 'true';  // log once, not once per worker
  console.log('📦 Setting up constants...');
  console.log(`  ENV:        ${process.env.ENV}`);
  console.log(`  BASE_URL:   ${process.env.BASE_URL || '(not set)'}`);
  console.log(`  USER_EMAIL: ${process.env.USER_EMAIL || '(not set)'}`);
  console.log(`  SKIP_AUTH:  ${fromEnvGetSkipAuth()}`);
}
