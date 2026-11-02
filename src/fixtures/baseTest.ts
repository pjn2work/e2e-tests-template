import * as fs from 'node:fs';

import { test as base, expect, type Page, type Locator } from '@playwright/test';

import { type EnvFixtures, envFixtures } from './envFixtures';
import { type PomFixtures, pomFixtures } from './pomFixtures';
import { type ApiFixtures, apiFixtures } from './apiFixtures';

interface PageFixtures {
  page: Page;
}

type AllFixtures = PageFixtures & EnvFixtures & PomFixtures & ApiFixtures;

/**
 * The project's `test`. Always import `test` / `expect` from here, never from `@playwright/test`.
 * On failure, the page HTML is attached to the report (`page-source`) to help debug locators.
 */
export const test = base.extend<AllFixtures>({
  page: async ({ page }, use, testInfo) => {
    await use(page);

    if (testInfo.status !== testInfo.expectedStatus) {
      const htmlContent = await page.content().catch(() => '');
      if (htmlContent) {
        await testInfo.attach('page-source', { body: htmlContent, contentType: 'text/html' });
        fs.writeFileSync(testInfo.outputPath('source.html'), htmlContent);
      }
    }
  },

  ...envFixtures,
  ...pomFixtures,
  ...apiFixtures,
});

export { expect, Page, Locator };
