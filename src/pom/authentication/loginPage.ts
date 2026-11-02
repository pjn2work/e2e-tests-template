import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import { BASE_URL, PagePath } from '../urls';
import { escapeRegex, step } from '../common';

/**
 * Login page — used by the setup project (`src/tests/auth.setup.ts`) to create the shared session.
 * TODO(template): adapt the locators and the post-login check to your app.
 * Prefer `getByTestId` / `getByRole` / `getByLabel` over CSS selectors.
 */
export class LoginPage {
  readonly page: Page;
  readonly testInfo?: TestInfo;

  readonly inputEmail: Locator;
  readonly inputPassword: Locator;
  readonly btnLogin: Locator;
  readonly msgLoginError: Locator;

  constructor(page: Page, testInfo?: TestInfo) {
    this.page = page;
    this.testInfo = testInfo;

    this.inputEmail = page.getByLabel(/email/i);
    this.inputPassword = page.getByLabel(/password/i);
    this.btnLogin = page.getByRole('button', { name: /log in|sign in/i });
    this.msgLoginError = page.getByRole('alert');
  }

  async goto() {
    await this.page.goto(BASE_URL + PagePath.LOGIN);
    await expect(this.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL)));
  }

  @step('Log in using credentials')
  async stepLoginUsingCredentials(email: string, password: string) {
    await this.inputEmail.fill(email);
    await this.inputPassword.fill(password);
    await this.btnLogin.click();
    // TODO(template): assert something only a logged-in user sees (e.g. the user menu)
    await expect(this.btnLogin).toBeHidden();
  }

  @step('Try to log in with invalid credentials')
  async stepLoginExpectingError(email: string, password: string) {
    await this.inputEmail.fill(email);
    await this.inputPassword.fill(password);
    await this.btnLogin.click();
    await expect(this.msgLoginError).toBeVisible();
  }
}
