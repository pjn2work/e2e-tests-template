import { type APIRequestContext, type APIResponse, type Page } from '@playwright/test';
import { API_URL } from '../pom/urls';
import { fromEnvGetApiToken } from '../pom/constants';

/** Max wait for a single API call. A timeout is a real failure (slow backend), not something to retry. */
export const API_TIMEOUT = 30_000;

/**
 * Base class for API clients (`src/api/api*.ts`). Tests use API clients for setup data and teardown —
 * never to replace the UI flow under test.
 *
 * Auth: sends `Authorization: Bearer $API_TOKEN` when `API_TOKEN` is set; otherwise, when a `page` is
 * given, the request shares the browser context's cookies (`page.request`), i.e. the logged-in session.
 * `Content-Type: application/json` is added only by `post` / `patch` when a body is passed.
 * TODO(template): adapt `headers()` if your API authenticates differently (CSRF token, API key header…).
 */
export class ApiClient {
    readonly request: APIRequestContext;
    readonly page?: Page;
    readonly apiBase: string = API_URL;

    constructor(request: APIRequestContext, page?: Page) {
        this.request = request;
        this.page = page;
    }

    /** Request context to use: the page's (shares the session cookies) when there is no API token. */
    protected get ctx(): APIRequestContext {
        return !fromEnvGetApiToken() && this.page ? this.page.request : this.request;
    }

    /** Auth headers only. Subclasses add their own (CSRF, API key) by overriding this. */
    protected headers(): Record<string, string> {
        const token = fromEnvGetApiToken();
        return token ? { Authorization: `Bearer ${token}` } : {};
    }

    /** Auth headers, plus a JSON content type when the call sends a body. */
    private requestHeaders(data?: unknown): Record<string, string> {
        return data !== undefined
            ? { 'Content-Type': 'application/json', ...this.headers() }
            : this.headers();
    }

    protected url(path: string): string {
        return `${this.apiBase.replace(/\/$/, '')}${path}`;
    }

    protected get(path: string): Promise<APIResponse> {
        return this.ctx.get(this.url(path), { headers: this.requestHeaders(), timeout: API_TIMEOUT });
    }

    protected post(path: string, data?: unknown): Promise<APIResponse> {
        return this.ctx.post(this.url(path), { headers: this.requestHeaders(data), data, timeout: API_TIMEOUT });
    }

    protected patch(path: string, data?: unknown): Promise<APIResponse> {
        return this.ctx.patch(this.url(path), { headers: this.requestHeaders(data), data, timeout: API_TIMEOUT });
    }

    protected delete(path: string): Promise<APIResponse> {
        return this.ctx.delete(this.url(path), { headers: this.requestHeaders(), timeout: API_TIMEOUT });
    }
}
