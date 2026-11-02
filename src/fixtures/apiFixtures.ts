import { ApiItems } from '../api/apiItems';

/*
 * Every API client gets an `api*` fixture. Constructor signature: `(request, page)` — passing the page lets the
 * client reuse the logged-in session cookies when no API token is configured (see `ApiClient`).
 */
export interface ApiFixtures {
  apiItems: ApiItems;
}

export const apiFixtures: Parameters<typeof import('@playwright/test').test.extend<ApiFixtures>>[0] = {
  apiItems: async ({ request, page }, use) => {
    await use(new ApiItems(request, page));
  },
};
