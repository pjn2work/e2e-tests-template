/*
    Opens the app in a browser with the Playwright recorder, already logged in (reuses or creates the session).
    Run as:
      $ npm run codegen
*/

import { chromium } from '@playwright/test';
import {
    fromEnvGetBaseUrl,
    fromEnvGetEmail,
    fromEnvGetEnvironment,
    fromEnvGetPassword,
    fromEnvGetSkipAuth,
    getAuthFilePath,
} from '../pom/constants';
import { isAuthStillValid, saveUserSession } from '../utils/auth';
import { LoginPage } from '../pom/authentication/loginPage';

async function launchCodegen() {
    const urlBase: string = fromEnvGetBaseUrl();
    const storagePath: string = getAuthFilePath();
    const skipAuth = fromEnvGetSkipAuth();
    const authSessionValid: boolean = !skipAuth && isAuthStillValid(storagePath);

    console.log(`🚀 Launching recorder for [${fromEnvGetEnvironment()}] at ${urlBase}...`);

    const browser = await chromium.launch({ headless: false });
    const context = await browser.newContext({
        storageState: authSessionValid ? storagePath : undefined,
        viewport: { width: 1600, height: 1200 },
    });
    const page = await context.newPage();

    if (!skipAuth && !authSessionValid) {
        const pom = new LoginPage(page);
        await pom.goto();
        await pom.stepLoginUsingCredentials(fromEnvGetEmail(), fromEnvGetPassword());
        await saveUserSession(page, storagePath);
    }

    await page.goto(urlBase);
    await page.pause();  // opens the recorder; keeps running until the browser is closed
    await browser.close();
}

launchCodegen().catch((err) => {
    console.error('Error launching recorder:', err);
    process.exit(1);
});
