import { defineConfig, devices } from '@playwright/test';
import {
  BROWSER_PROXY,
  Environments,
  EXPECT_TIMEOUT,
  TEST_TIMEOUT,
  fromEnvGetBaseUrl,
  fromEnvGetEnvironment,
  getAuthFilePath,
} from './src/pom/constants';

const BASE_URL = fromEnvGetBaseUrl();
const ENV = fromEnvGetEnvironment();

export default defineConfig({
  globalSetup: './src/scripts/global-setup.ts',

  testDir: './src/tests',
  // Maximum time one test can run for (environment-specific — see constants.ts)
  timeout: TEST_TIMEOUT,
  expect: {
    timeout: EXPECT_TIMEOUT,
    toHaveScreenshot: {
      // Allow up to 2% pixel difference before failing (anti-aliasing, sub-pixel rendering)
      maxDiffPixelRatio: 0.02,
      // Freeze CSS animations/transitions so they don't cause flaky diffs
      animations: 'disabled',
    },
  },

  // Visual regression baselines — committed to git, organised by test folder:
  // src/snapshots/{testFileDir}/{screenshotName}-{projectName}.png
  snapshotDir: './src/snapshots',
  snapshotPathTemplate: '{snapshotDir}/{testFileDir}/{arg}-{projectName}{ext}',

  fullyParallel: true,
  // Fail the build on CI if you accidentally left test.only in the source code
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? (process.env.PLAYWRIGHT_RETRIES ? parseInt(process.env.PLAYWRIGHT_RETRIES) : 1) : 0,
  workers: process.env.PLAYWRIGHT_WORKERS ? parseInt(process.env.PLAYWRIGHT_WORKERS) : (process.env.CI ? 3 : 2),

  reporter: process.env.CI
    ? [
        ['html'],
        ['blob'],
        ['junit', { outputFile: 'test-results/junit.xml' }],
        ['./src/utils/custom-reporter.js'],
      ]
    : [
        ['html'],
        ['junit', { outputFile: 'test-results/junit.xml' }],
        ['./src/utils/custom-reporter.js'],
      ],

  use: {
    actionTimeout: EXPECT_TIMEOUT,
    baseURL: BASE_URL,

    // Optional proxy (USE_PROXY=true + PROXY_SERVER), e.g. an SSH SOCKS tunnel to a private environment
    proxy: BROWSER_PROXY,

    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    screenshot: 'only-on-failure',

    headless: !!process.env.CI,
    ignoreHTTPSErrors: true,

    // Locators: page.getByTestId('x') matches data-testid="x".
    // TODO(template): set testIdAttribute if your frontend uses another attribute (e.g. 'data-cy').
    // testIdAttribute: 'data-cy',

    locale: 'en-GB',

    launchOptions: {
      // Delay after each action (ms) — a higher value on PROD avoids rate limiting (429)
      slowMo: process.env.SLOW_MO ? parseInt(process.env.SLOW_MO) : (ENV === Environments.PROD ? 500 : 0),
    },
  },

  projects: [
    // Logs in once and saves the session (see src/tests/auth.setup.ts)
    {
      name: 'setup',
      testMatch: /.*\.setup\.ts/,
    },

    // Unit tests for the framework's own helpers (no browser session needed)
    {
      name: 'unit',
      testMatch: /\/unit\/.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },

    // E2E + visual tests, reusing the session saved by `setup`
    {
      name: 'chromium',
      testIgnore: /\/unit\//,
      use: {
        ...devices['Desktop Chrome'],
        storageState: getAuthFilePath(),
        viewport: { width: 1600, height: 1200 },
      },
      dependencies: ['setup'],
    },
  ],
});
