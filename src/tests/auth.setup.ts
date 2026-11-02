import { test as setup } from '../fixtures/baseTest';
import { fromEnvGetSkipAuth, getAuthFilePath } from '../pom/constants';
import { isAuthStillValid, saveEmptySession, saveUserSession } from '../utils/auth';

const authFile = getAuthFilePath();

/*
 * "Login once": runs ONCE per machine (not per test, not per worker) before the `chromium` project,
 * and saves the session to playwright/.auth/user_{ENV}.json, which every test reuses.
 *   - 20 tests, 8 workers, 1 machine  → called once
 *   - 20 tests, 8 workers, 2 machines → called twice (once per machine)
 * `npm run clean:auth` deletes the session and forces a new login.
 */
setup('[SETUP] Authenticate and save the session', async ({ page, pomLoginPage, envEmail, envPassword }) => {
  console.log(`🔧 ENV=${process.env.ENV} | BASE_URL=${process.env.BASE_URL} | Auth file: ${authFile}`);

  if (fromEnvGetSkipAuth()) {
    console.log('🚪 SKIP_AUTH=true — saving an empty session.');
    saveEmptySession(authFile);
    return;
  }

  if (isAuthStillValid(authFile)) {
    console.log('🪪 Still valid login session found. Skipping authentication.');
    return;
  }

  if (!envEmail || !envPassword) {
    throw new Error('USER_EMAIL / USER_PASSWORD are not set in .env.secret (or set SKIP_AUTH=true for apps without login).');
  }

  console.log(`🗝️ Logging in as [${envEmail}]...`);
  await pomLoginPage.goto();
  await pomLoginPage.stepLoginUsingCredentials(envEmail, envPassword);

  await saveUserSession(page, authFile);

  // TODO(template): one-off data setup every test can rely on (keep it idempotent — it runs on every login).
});
