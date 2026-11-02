import { fromEnvGetApiUrl, fromEnvGetBaseUrl } from './constants';

export const BASE_URL: string = fromEnvGetBaseUrl();
export const API_URL: string = fromEnvGetApiUrl();

/**
 * Frontend routes, relative to BASE_URL. Never inline URL strings in POMs or specs — add them here.
 * Use `:param` placeholders for dynamic segments and replace them at runtime.
 *
 * @example
 * await expect(page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.HOME)));
 */
export enum PagePath {
    HOME = '/',
    LOGIN = '/login',  // TODO(template): your app's login route
    // ITEM = '/items/:itemId',
}

/**
 * Backend API paths — used by the API clients in `src/api/` and to wait for the requests a UI action triggers
 * (`page.waitForResponse(r => r.url().includes(ApiPath.X))`).
 */
export enum ApiPath {
    // ITEMS = '/items/',
}
