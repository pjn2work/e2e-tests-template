import { test } from '../../../fixtures/baseTest';
import { fromEnvGetSkipAuth } from '../../../pom/constants';

/*
 * Test plan — features exercised
 * ─────────────────────────────
 *  Authentication
 *    • Login using credentials
 *    • Login rejected with a wrong password
 */

// Start logged out, ignoring the shared session saved by the setup project
test.use({ storageState: { cookies: [], origins: [] } });

test.describe('Login', () => {
  // TODO(template): remove this skip once LoginPage matches your app
  test.skip(fromEnvGetSkipAuth(), 'SKIP_AUTH=true — the app under test has no login');

  test('Login using credentials', {
    tag: [
      '@level:critical',
      '@smoke',
      '@fg:authentication',
      '@fmap:f02t001',
      '@tid:0002',
    ],
  }, async ({ pomLoginPage, envEmail, envPassword }) => {
    await pomLoginPage.goto();
    await pomLoginPage.stepLoginUsingCredentials(envEmail, envPassword);
  });

  test('Login rejected with a wrong password', {
    tag: [
      '@level:high',
      '@fg:authentication',
      '@fmap:f02t002',
      '@tid:0003',
    ],
  }, async ({ pomLoginPage, envEmail }) => {
    await pomLoginPage.goto();
    await pomLoginPage.stepLoginExpectingError(envEmail, 'definitely-not-the-password');
  });
});
