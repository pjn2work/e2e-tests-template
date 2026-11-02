import { expect, test, type Locator, type Page } from '@playwright/test';

export function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Wraps a POM method in a `test.step` so it shows up as a named step in the report and trace.
 * Use it for static labels; for labels with runtime values use `test.step(\`... ${value}\`, ...)` instead.
 * Needs `this.testInfo` on the POM (the POM fixtures pass it); without it the method runs un-wrapped.
 *
 * @example
 * @step('Log in using credentials')
 * async stepLoginUsingCredentials(email: string, password: string) { ... }
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-function-type -- decorators wrap arbitrary methods */
export function step(stepName?: string) {
    return function decorator(
        target: Function,
        context: ClassMethodDecoratorContext
    ) {
        return function replacementMethod(this: any, ...args: any[]) {
            if (!this.testInfo) {
                return target.call(this, ...args);
            }
            const name = stepName ?? `${this.constructor.name}.${String(context.name)}`;
            return test.step(name, async () => {
                return await target.call(this, ...args);
            });
        };
    };
}
/* eslint-enable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-function-type */

/**
 * Asserts a toast/alert with the given text appears and closes it.
 * TODO(template): adapt the `toast` test id and the close button to your app's toast component.
 *
 * @param actionTimestamp - When the action that triggers the toast ran (ms). If the toast's auto-dismiss
 *                          delay (5 s) has already passed, the check is skipped.
 */
export async function closeAlertMessage(page: Page, filterText: string, actionTimestamp?: number, timeout: number = 10_000): Promise<void> {
  if (actionTimestamp && (Date.now() - actionTimestamp) / 1000 >= 5) {
    return;
  }

  const toast = page.getByTestId('toast').filter({ hasText: filterText });
  await expect(toast).toBeVisible({ timeout });
  await toast.getByRole('button').click();
  await expect(toast).toBeHidden();
}

/**
 * Registers a response listener for a GET request, runs the action that triggers it (e.g. fill + Enter),
 * awaits the response and asserts HTTP 200. Avoids racing the UI against the backend.
 *
 * @param endpoint      - URL fragment to match (prefer an `ApiPath` value)
 * @param requireSearch - Only match URLs that contain `search=`
 */
export async function waitForSearchResponse(page: Page, endpoint: string, action: () => Promise<void>, requireSearch = true, timeout?: number): Promise<void> {
  const responsePromise = page.waitForResponse(
      resp => resp.url().includes(endpoint)
          && resp.request().method() === 'GET'
          && (!requireSearch || resp.url().includes('search=')),
      { timeout },
  );
  await action();
  const resp = await responsePromise;
  expect(resp.status(), `Search ${endpoint} failed with ${resp.status()}`).toBe(200);
}

/**
 * Waits for an element exposing a `data-loading` attribute to finish loading before interacting with it.
 * Interacting while it is `"true"` is flaky: the element re-renders when the data arrives.
 */
export async function waitForLoaded(locator: Locator): Promise<void> {
  await expect(locator).toHaveAttribute('data-loading', 'false');
}
