# Developer Guide

How the framework is put together, how to write POMs and tests, and the practices that keep the suite fast and
non-flaky. Project-specific values (URLs, test IDs, routes, feature groups) are marked `TODO(template)` in the code.

## Table of Contents
- [Architecture Overview](#architecture-overview)
- [Setup](#setup)
- [Environment Configuration](#environment-configuration)
- [Running and Debugging Tests](#running-and-debugging-tests)
- [Authentication Strategy](#authentication-strategy)
- [Page Object Model (POM) Pattern](#page-object-model-pom-pattern)
- [Custom Fixtures](#custom-fixtures)
- [API Clients](#api-clients)
- [Writing Tests](#writing-tests)
- [Test Tags and Validation](#test-tags-and-validation)
- [Cleaning Up Test Data](#cleaning-up-test-data)
- [Waiting and Timing](#waiting-and-timing)
- [Utility Functions](#utility-functions)
- [Logging](#logging)
- [Visual Tests](#visual-tests)
- [Code Generation (Recorder)](#code-generation-recorder)
- [Linting and Type Checking](#linting-and-type-checking)
- [Anti-Patterns to Avoid](#anti-patterns-to-avoid)
- [Code Examples](#code-examples)
- [Quick Reference](#quick-reference)

---

## Architecture Overview

The project follows a **Page Object Model (POM)** architecture with custom Playwright fixtures: tests describe
*what* the user does, POMs know *how* to do it on the page, API clients set up and tear down data.

### Directory Structure

```
src/
├── api/                  # API clients (setup data + cleanup) — never replace the UI flow under test
│   ├── apiClient.ts      # Base class: URL building, auth headers, timeouts
│   └── apiItems.ts       # EXAMPLE client — replace with your resources
├── fixtures/             # Custom Playwright fixtures
│   ├── baseTest.ts       # Composes every fixture — import test/expect from here
│   ├── envFixtures.ts    # envEnvironment, envEmail, envPassword
│   ├── pomFixtures.ts    # pom* — one per POM class
│   └── apiFixtures.ts    # api* — one per API client
├── pom/                  # Page Object Model classes
│   ├── common.ts         # @step decorator, toast/search/data-loading helpers, escapeRegex
│   ├── constants.ts      # Environments enum, env helpers, timeouts, auth file path
│   ├── urls.ts           # BASE_URL, API_URL, PagePath, ApiPath
│   ├── authentication/   # LoginPage (used by the setup project)
│   └── example/          # EXAMPLE TodoPage (TodoMVC demo) — delete once you have real POMs
├── tests/
│   ├── auth.setup.ts     # "Login once" setup project
│   ├── e2e/{feature}/    # E2E specs (*.spec.ts)
│   ├── visual/{feature}/ # Visual regression specs (*.visual.spec.ts)
│   └── unit/             # Unit tests of the framework's own helpers
├── utils/
│   ├── auth.ts           # Session validity / save
│   ├── cleanup.ts        # runCleanup()
│   ├── registerCleanup.ts# registerCleanup() — afterEach that deletes what a test created
│   ├── common.ts         # RUN_PREFIX, random strings, emails, OTP, dates (+ re-exports logging)
│   ├── fileCompare.ts    # Compare exported JSON/YAML files with <DONTCARE> wildcards
│   ├── gmail.ts          # Read emails sent by the app (optional)
│   ├── logging.ts        # log / logWarn / logError
│   └── custom-reporter.js# Compact console reporter
├── scripts/              # Validator, codegen, visual check, Confluence sync, pipeline_analysis (Python)
├── assets/               # Files tests upload/compare (paths centralised in AssetFile, constants.ts)
├── snapshots/            # Visual baselines (committed)
└── docs/                 # This guide, test strategy, CI, visual testing, fmap sync
```

### Key Design Principles

1. **Separation of concerns** — POMs handle UI interactions; tests express the scenario and its data.
2. **Reusability** — every user action is a `step*` method on a POM, written once.
3. **Fixtures, not `new`** — tests receive POMs and API clients ready to use.
4. **Environment agnostic** — everything environment-specific comes from `.env` / `.env.secret`.
5. **Login once** — one login per machine; every test reuses the saved session.
6. **Independent tests** — no test relies on another's data or on execution order.
7. **Teardown never fails a test** — cleanup runs in after hooks through `runCleanup`.

---

## Setup

```bash
npm install
npx playwright install          # browsers (add --with-deps on a fresh Linux machine)
cp .env.example .env.secret     # then fill in ENV, USER_EMAIL, USER_PASSWORD…
```

Out of the box the template targets the public TodoMVC demo with `SKIP_AUTH=true`, so `npm test` works before
you change anything. To point it at your app:

1. Set `BASE_URL_{ENV}` (and optionally `API_URL_{ENV}`) in `.env`.
2. Adapt `LoginPage` (`src/pom/authentication/loginPage.ts`) and `PagePath.LOGIN`, then set `SKIP_AUTH=false`
   in `.env.secret` and in the CI variable of the same name. While it stays `true`, `login.spec.ts` skips
   both tests, so the `authentication-*` jobs select nothing.
3. Set `AUTH_SESSION_COOKIE` to your session cookie (see [Authentication Strategy](#authentication-strategy)).
4. If your frontend uses another test-id attribute (e.g. `data-cy`), set `testIdAttribute` in `playwright.config.js`.
5. Replace the `example` POM/specs/API client with your own and rename the feature groups (also in `.gitlab-ci.yml`).

---

## Environment Configuration

### Env files

| File | Committed | Purpose |
|------|-----------|---------|
| `.env` | Yes | Static, non-sensitive config: `BASE_URL_{ENV}`, `API_URL_{ENV}`, session cookie name |
| `.env.secret` | No (gitignored) | Dynamic config and secrets — copy from `.env.example` |

Both are loaded by `src/pom/constants.ts`; `.env.secret` takes precedence (`override: true`). In CI the same
variables come from CI/CD variables.

**`.env.secret` — dynamic variables** (change per run):
```bash
ENV=QA                    # one key of the Environments enum: QA, STG, PROD
USER_EMAIL=user@test.com  # test user
USER_PASSWORD=...         # test user password
SKIP_AUTH=false           # true = the app has no login (empty session)
# SLOW_MO=500             # optional: delay after each action (ms) — PROD defaults to 500 to avoid rate limits
# API_TOKEN=...           # optional: bearer token for the API clients
# USE_PROXY=true          # optional: browser proxy, e.g. an SSH SOCKS tunnel
# PROXY_SERVER=socks5://127.0.0.1:1080
# VERBOSE=true            # show log() output in CI
```

**`.env` — static variables** (one per environment):
```bash
BASE_URL_QA="https://qa.example.com"
BASE_URL_STG="https://stg.example.com"
BASE_URL_PROD="https://example.com"
#API_URL_QA="https://api.qa.example.com"   # defaults to BASE_URL_QA
#AUTH_SESSION_COOKIE="sessionid"
```

### Constants and helpers (`src/pom/constants.ts`)

```typescript
fromEnvGetEnvironment();  // Environments.QA — throws on a missing/invalid ENV
fromEnvGetBaseUrl();      // BASE_URL_{ENV}
fromEnvGetApiUrl();       // API_URL_{ENV}, falls back to the base URL
fromEnvGetEmail();        // USER_EMAIL
fromEnvGetPassword();     // USER_PASSWORD
fromEnvGetSkipAuth();     // SKIP_AUTH as boolean
fromEnvGetApiToken();     // API_TOKEN
getAuthFilePath();        // playwright/.auth/user_{ENV}.json

EXPECT_TIMEOUT;           // shared expect/action timeout (doubled on slow environments)
TEST_TIMEOUT;             // per-test timeout
AssetFile.X;              // paths to files under src/assets/ — keep every asset path here
```

Put the project's enums (roles, plans, statuses…) in `constants.ts` too, so tests and POMs share them.

### URL management (`src/pom/urls.ts`)

```typescript
import { BASE_URL, API_URL, PagePath, ApiPath } from '../urls';

await this.page.goto(BASE_URL + PagePath.HOME);
await expect(this.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.HOME)));

// Dynamic segments: ':param' placeholders replaced at runtime
await this.page.goto(BASE_URL + PagePath.ITEM.replace(':itemId', id));

// Backend endpoints, also for waitForResponse predicates
const response = this.page.waitForResponse(r => r.url().includes(ApiPath.ITEMS) && r.request().method() === 'POST');
```

Never inline a URL in a POM or spec — add a `PagePath` / `ApiPath` entry.

### Adding an environment

1. Add `BASE_URL_NEWENV` (and `API_URL_NEWENV` if needed) to `.env`.
2. Add `NEWENV = 'NEWENV'` to the `Environments` enum.
3. Add it to the `ENV` choices in `.gitlab-ci.yml` and, if you use trend analysis, to the `-env` choices of
   `src/scripts/pipeline_analysis/analyze_trends.py`.
4. Decide whether it is "slow" (`IS_SLOW_ENV` in `constants.ts` doubles the timeouts).

---

## Running and Debugging Tests

```bash
npm test                                          # everything (setup + unit + chromium)
npx playwright test src/tests/e2e/example         # one folder
npx playwright test todo.spec.ts:20               # one test by line
npx playwright test --grep "@level:(critical|high)"
npx playwright test --grep "@fg:example" --grep-invert "@type:visual"
npx playwright test --project=chromium --headed   # watch it run
npx playwright test --debug                       # step through with the inspector (timeouts disabled)
npx playwright test --ui                          # UI mode: time-travel, watch mode, locator picker
npx playwright test --trace on                    # force traces even for passing tests
npm run test:unit                                 # framework unit tests only
ENV=STG npm test                                  # override ENV for one run
```

### Reports and traces

```bash
npx playwright show-report                        # HTML report of the last run
npx playwright show-trace test-results/<test>/trace.zip
```

On failure the framework keeps the **trace**, **video** and **screenshot** (`retain-on-failure`), and the enhanced
`page` fixture attaches the page HTML (`page-source`) — open it to check what a locator actually saw.

The trace is the first thing to open on a failure: every step, every action with before/after DOM snapshots,
console logs and network requests. Check the network tab for slow or failed backend calls before blaming the test.

### Locally vs CI

| | Local | CI |
|---|---|---|
| Headless | no (`headless: !!process.env.CI`) | yes |
| Workers | 2 (`PLAYWRIGHT_WORKERS`) | 3 |
| Retries | 0 | 1 (`PLAYWRIGHT_RETRIES`) |
| Reporters | html, junit, console | + blob (merged into one report) |
| `log()` output | shown | hidden unless `VERBOSE=true` |

### Private environments (proxy)

Set `USE_PROXY=true` and `PROXY_SERVER` (default `socks5://127.0.0.1:1080`) to route the browser through a proxy,
e.g. `ssh -D 1080 -N bastion`. `src/scripts/global-setup.ts` fails fast with a clear message when the proxy is
unreachable, instead of every test timing out.

---

## Authentication Strategy

The `setup` project (`src/tests/auth.setup.ts`) runs **once per machine** before the `chromium` project:

1. If `SKIP_AUTH=true`, it saves an empty session and stops.
2. If the saved session `playwright/.auth/user_{ENV}.json` is still valid, it does nothing.
3. Otherwise it logs in with `LoginPage.stepLoginUsingCredentials` and saves cookies + local storage.

Every test then starts with `storageState` = that file, i.e. already logged in.

**Session validity** (`src/utils/auth.ts → isAuthStillValid`):
- with `AUTH_SESSION_COOKIE` set: the cookie exists and does not expire within the next 30 minutes;
- otherwise: the file is younger than `AUTH_MAX_AGE_MINUTES` (default 60).

```bash
npm run clean:auth        # delete saved sessions — forces a new login on the next run
```

Session files are per environment, so runs against different environments do not overwrite each other.

**Tests that must start logged out** (login, sign-up, password reset) override the storage state:

```typescript
test.use({ storageState: { cookies: [], origins: [] } });
```

**Tests that need another user**: create a new browser context in the test with its own login, or a second setup
project with its own auth file. Never log the shared user out — every parallel test uses that session; if a test
must invalidate a session, use a dedicated user.

**One-off data setup** every test relies on (a default project, a feature flag…) belongs at the end of
`auth.setup.ts`; keep it idempotent, it runs on every new login.

---

## Page Object Model (POM) Pattern

### POM class structure

```typescript
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { BASE_URL, PagePath } from '../urls';
import { escapeRegex, step } from '../common';

export class ItemsPage {
  readonly page: Page;
  readonly testInfo?: TestInfo;

  // Locators — readonly properties, created in the constructor
  readonly btnAddItem: Locator;
  readonly inputItemName: Locator;
  readonly tableRows: Locator;

  // Nested components (forms, drawers, modals)
  readonly formAddItem: AddItemForm;

  constructor(page: Page, testInfo?: TestInfo) {
    this.page = page;
    this.testInfo = testInfo;

    this.btnAddItem = page.getByTestId('add-item-btn');
    this.inputItemName = page.getByRole('textbox', { name: 'Name' });
    this.tableRows = page.getByTestId('items-table').getByRole('row');
    this.formAddItem = new AddItemForm(page, testInfo);
  }

  async goto() {
    await this.page.goto(BASE_URL + PagePath.ITEMS);
    await expect(this.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.ITEMS)));
  }

  /** Locator accessor for dynamic elements — specs use these instead of building locators. */
  row(name: string): Locator {
    return this.tableRows.filter({ hasText: name });
  }

  // Static label → @step decorator
  @step('Open the add item form')
  async stepOpenAddItemForm() {
    await this.btnAddItem.click();
    await expect(this.formAddItem.container).toBeVisible();
  }

  // Label with runtime values → test.step
  async stepAddItem(name: string): Promise<string> {
    return await test.step(`Add item "${name}"`, async () => {
      await this.stepOpenAddItemForm();
      const response = this.page.waitForResponse(r => r.url().includes(ApiPath.ITEMS) && r.request().method() === 'POST');
      await this.formAddItem.stepFillAndSubmit(name);
      const created = await (await response).json();
      await expect(this.row(name)).toBeVisible();
      return created.id;   // return IDs so the test can register cleanup
    });
  }
}

// Nested component — exported only when tests need its type
class AddItemForm {
  readonly container: Locator;
  readonly inputName: Locator;
  readonly btnSubmit: Locator;

  constructor(page: Page, readonly testInfo?: TestInfo) {
    this.container = page.getByRole('dialog', { name: 'Add item' });
    this.inputName = this.container.getByRole('textbox', { name: 'Name' });
    this.btnSubmit = this.container.getByRole('button', { name: 'Save' });
  }

  async stepFillAndSubmit(name: string) {
    await test.step('Fill and submit the add item form', async () => {
      await this.inputName.fill(name);
      await this.btnSubmit.click();
      await expect(this.container).toBeHidden();
    });
  }
}
```

The `@step` decorator (`src/pom/common.ts`) wraps the method in `test.step` so it appears as a named step in the
report and trace. It needs `this.testInfo` (the POM fixtures pass it); without it the method runs un-wrapped, so a
POM instantiated outside a test (e.g. in `codegen.ts`) still works.

### POM best practices

✅ **DO**

1. **Make `testInfo` optional** — `constructor(page: Page, testInfo?: TestInfo)`.
2. **Declare locators `readonly`** and create them in the constructor (locators are lazy — creating them is free).
3. **Prefix action methods with `step`** — `@step('...')` for static labels, `test.step(\`... ${x}\`)` for dynamic ones.
4. **End every step with a verification** — a step is "done" only when the UI confirms it (toast, URL, row visible,
   dialog closed). The next step then starts from a known state.
5. **Return what the test needs** — created IDs (for cleanup), generated values.
6. **Wait for the backend when the UI depends on it** — `waitForResponse` registered *before* the action (see
   [Waiting and Timing](#waiting-and-timing)).
7. **Expose dynamic elements through accessor methods** (`row(name)`, `item(name)`) instead of building locators in specs.
8. **Include a `goto()`** that navigates and verifies the URL.
9. **Use `EXPECT_TIMEOUT`** from `constants.ts` when a step needs an explicit timeout — never hardcode durations.

❌ **DON'T**

1. Create a POM for every component — one per logical page/section, nested classes for forms/drawers.
2. Put assertions or navigation in the constructor.
3. Hardcode URLs — use `BASE_URL + PagePath.X`.
4. Put locators in spec files — every locator lives in a POM.
5. Swallow errors in a step (`try { ... } catch {}`) — let Playwright fail the test with a precise message.

### Locator selection strategy

Priority order:
1. **Test ID**: `getByTestId('add-item-btn')` → `data-testid="add-item-btn"` (attribute configurable in
   `playwright.config.js` → `testIdAttribute`). Ask the frontend team to add test IDs where they are missing and
   keep a shared constants file of them.
2. **Role + accessible name**: `getByRole('button', { name: 'Save' })` — also checks accessibility.
3. **Label / placeholder**: `getByLabel('Email')`, `getByPlaceholder('Search')`.
4. **Text**: `getByText('Welcome')` — sparingly, breaks with copy changes and translations.
5. **CSS / XPath**: last resort.

```typescript
// ✅ Stable and semantic
this.inputEmail = page.getByRole('textbox', { name: 'Email' });
this.btnSubmit = page.getByTestId('submit-btn');
this.btnLogin = page.getByRole('button', { name: 'Log in', exact: true });

// ⚠️ Acceptable when necessary — scope it
this.sidebar = page.locator('aside');
this.sidebarLinks = this.sidebar.getByRole('link');

// ❌ Fragile — depends on DOM structure
this.button = page.locator('div > button:nth-child(2)');
```

Scope locators to their container (`this.container.getByRole(...)`) so the same label elsewhere on the page never
matches, and prefer `filter({ hasText })` / `filter({ has })` over positional `nth()`.

### Nested components

Keep nesting shallow (2–3 levels): `pomItemsPage.formAddItem.inputName`, not
`pom.sidebar.settings.items.form.inputName`. A component used by several pages (e.g. a shared confirmation dialog)
gets its own exported class, instantiated by each POM that shows it.

---

## Custom Fixtures

Fixtures are Playwright's dependency injection: tests declare what they need and receive it ready to use.
They are split across three files and composed in `src/fixtures/baseTest.ts`.

| Fixture | File | Provides |
|---|---|---|
| `envEnvironment`, `envEmail`, `envPassword` | `envFixtures.ts` | Values from the env files |
| `pomLoginPage`, `pomTodoPage`, … | `pomFixtures.ts` | One instance per POM class, with `testInfo` |
| `apiItems`, … | `apiFixtures.ts` | One instance per API client, sharing the page's session |
| `page` (enhanced) | `baseTest.ts` | Attaches the page HTML to the report on failure |

```typescript
import { test, expect } from '../../../fixtures/baseTest';   // never from '@playwright/test'

test('...', async ({ pomItemsPage, apiItems, envEmail }) => { ... });
```

### Adding a POM fixture

```typescript
// src/fixtures/pomFixtures.ts
import { ItemsPage } from '../pom/items/itemsPage';

export interface PomFixtures {
  // ...
  pomItemsPage: ItemsPage;
}

export const pomFixtures = {
  // ...
  pomItemsPage: async ({ page }, use, testInfo) => {
    await use(new ItemsPage(page, testInfo));
  },
};
```

API clients are added the same way in `apiFixtures.ts` (`new ApiX(request, page)`).

Fixtures are created lazily: a test only pays for the fixtures it destructures.

---

## API Clients

API clients (`src/api/api*.ts`) extend `ApiClient` and are used for **test data setup** (create what the test
needs but does not test) and **cleanup**. They never replace the UI flow under test.

```typescript
export class ApiItems extends ApiClient {
  async createItem(name: string): Promise<Item> {
    const response = await this.post(ApiPath.ITEMS, { name });
    expect(response.ok(), `Create item failed: HTTP ${response.status()}`).toBeTruthy();
    return await response.json();
  }
}
```

**Authentication** (`ApiClient.headers()`):
- `API_TOKEN` set → `Authorization: Bearer $API_TOKEN`;
- otherwise, when constructed with a `page`, requests go through `page.request` and share the browser session
  cookies (the logged-in user).
- `Content-Type: application/json` is sent only by `post` / `patch` when a body is passed. `get` and `delete`
  send the auth headers alone.
- Adapt `headers()` if your API needs a CSRF token or an API-key header.

**Conventions**
- Endpoints come from `ApiPath`; base URL from `API_URL_{ENV}` (defaults to the base URL).
- `API_TIMEOUT` (30 s) per call. A timeout is a **real failure** (slow backend) — don't add retries to hide it.
- Setup helpers fail loudly (assert the status); cleanup helpers never throw — see below.
- **Cleanup helper contract**: `deleteXByIdOrName(id?, name?) → Promise<boolean>` — deletes by ID, or searches
  by name when the ID was never captured; an absent object counts as success; returns `false` only when the object
  exists and could not be deleted; logs HTTP errors with `logWarn` instead of throwing.

---

## Writing Tests

### Test file structure

```typescript
import { test } from '../../../fixtures/baseTest';
import { RUN_PREFIX } from '../../../utils/common';

/*
 * Test plan — features exercised
 * ─────────────────────────────
 *  Items
 *    • Add an item
 *    • Delete an item
 */

test('Add and delete an item', {
  tag: [
    '@level:critical',
    '@fg:items',
    '@fmap:f03t001',
    '@fmap:f03t002',
    '@tid:0042',          // assigned by `npm run tests:validation`
  ],
  annotation: [
    { type: 'issue', description: 'https://your-tracker/browse/PROJ-123' },
  ],
}, async ({ pomItemsPage }) => {
  const name = `${RUN_PREFIX}item`;

  // 1. Add
  await pomItemsPage.goto();
  await pomItemsPage.stepAddItem(name);

  // 2. Delete
  await pomItemsPage.stepDeleteItem(name);
});
```

- Specs live in `src/tests/e2e/{feature}/` and import from `fixtures/baseTest` (three levels up).
- Start the file with the **test plan comment** listing the features it exercises.
- Specs call POM steps and pass data; they contain no locators and no low-level page calls.
- Number the phases of a longer test (`// 1.`, `// 2.`) — it makes failures easy to locate.
- Use `RUN_PREFIX` in the names of everything a test creates (see [Cleaning Up Test Data](#cleaning-up-test-data)).

### Annotations

```typescript
annotation: [
  { type: 'issue', description: 'https://your-tracker/browse/PROJ-123' },  // bug/story the test covers
  { type: 'docs', description: 'https://docs.example.com/feature' },
]
```

### Describe blocks

Tags and annotations set on a `describe` are inherited by its tests (the validator understands this):

```typescript
test.describe('Items', { tag: ['@fg:items', '@level:high'] }, () => {
  test('Rename an item', { tag: ['@fmap:f03t003'] }, async ({ pomItemsPage }) => { ... });
  test('Filter items', { tag: ['@fmap:f03t004'] }, async ({ pomItemsPage }) => { ... });
});
```

### Serial tests

Default to independent tests. Use serial mode only for a multi-step workflow on shared state that is too expensive
to rebuild per test (e.g. create → configure → verify a resource that takes minutes to provision):

```typescript
import { test, type Page } from '../../../fixtures/baseTest';
import { ItemsPage } from '../../../pom/items/itemsPage';

test.describe.configure({ mode: 'serial' });

let page: Page;
const created: { id?: string; name?: string } = {};

test.describe('Item lifecycle', { tag: ['@fg:items', '@level:high'] }, () => {
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
  });

  test.afterAll(async ({ apiItems }) => {
    await runCleanup(`delete item "${created.name}"`, () => apiItems.deleteItemByIdOrName(created.id, created.name));
    await page.close();
  });

  test('1) Create', { tag: ['@fmap:f03t001'] }, async ({}, testInfo) => {
    const pom = new ItemsPage(page, testInfo);   // shared page → instantiate the POM directly
    created.name = `${RUN_PREFIX}lifecycle`;
    await pom.goto();
    created.id = await pom.stepAddItem(created.name);
  });

  test('2) Rename', { tag: ['@fmap:f03t003'] }, async ({}, testInfo) => { ... });
});
```

- `test.describe.configure({ mode: 'serial' })` goes before the describe; when one test fails, the rest are skipped.
- Fixtures create a fresh page per test, so serial tests sharing a page **instantiate POMs directly** — the one
  exception to "use fixtures".
- Shared objects are cleaned up in `test.afterAll`.

---

## Test Tags and Validation

Tag format: `@category:value`.

| Tag | Required | Meaning |
|---|---|---|
| `@level:(critical\|high\|medium\|low)` | ✅ (except visual tests) | Priority: decides the CI stage |
| `@fg:{feature}` | ✅ | Feature group = folder = CI job (`example`, `authentication`, …) |
| `@tid:NNNN` | ✅ | Unique 4-digit test ID, assigned by `npm run tests:validation` |
| `@fmap:fNNtNNN` | ✅ | Feature-map entry the test covers (several allowed) |
| `@smoke` | | Fast tests that detect breakage early, whatever their level |
| `@release` | | Release readiness gate |
| `@slow` | | Only for tests that take **more than 5 minutes** (otherwise `test.setTimeout(N)`) |
| `@type:visual` | | Visual regression test — routed to the visual stage, needs no `@level` |
| `@cycle:YYYY.N` | | Release cycle when the test was added |

**Level guidelines**
- `critical` — the golden path of a feature; if it breaks, users are blocked.
- `high` — important features and the main error paths.
- `medium` — secondary features, edge cases, negative validations.
- `low` — nice-to-have coverage, cosmetic states.

**Validator** — run it after adding or changing tests:

```bash
npm run tests:validation
```

It assigns missing `@tid`s (editing the spec files in place — commit the change), prints the distribution of tests
per feature group × level and × optional tag, validates the required tags (exactly one `@fg`, `@level` and `@tid`,
valid values, unique `@tid`, at least one well-formed `@fmap`) and checks that every `(@fg, level)` combination has
a CI job (`{feature}-ch|ml|release|visual`). It exits 1 when it finds problems. `src/tests/unit/` is not validated.

`@tid` values are permanent: never renumber or reuse them — reports, trend analysis and the feature map refer to them.
`@fmap` IDs come from the feature map; see `src/docs/fmap-confluence-sync.md` if you keep it on Confluence.

**Running by tag**
```bash
npx playwright test --grep "@smoke"
npx playwright test --grep "@fg:items" --grep "@level:(critical|high)"   # repeated --grep = OR
npx playwright test --grep "^(?=.*@fg:items)(?=.*@level:critical)"       # AND (lookaheads)
```

---

## Cleaning Up Test Data

Every object a test creates must be deleted by the test, **in an after hook — never in `try/finally` inside the
test**. When a test times out its `finally` block does not run; `afterEach` / `afterAll` always do.

### `runCleanup(label, action)` — `src/utils/cleanup.ts`

Runs one teardown action as a `[cleanup] <label>` step that **never fails the test**: errors, a `false` result and
hangs (default cap 29 s) are attached to the report as warnings, and the next cleanup still runs. Each call also
extends the hook's timeout, so a slow cleanup can't become "timeout exceeded while running afterEach".

### `registerCleanup(kind, deleteFn)` — `src/utils/registerCleanup.ts`

Registers the `afterEach` for you and returns an object the test fills in:

```typescript
import { registerCleanup } from '../../../utils/registerCleanup';
import { ApiItems } from '../../../api/apiItems';

const createdItem = registerCleanup('item', (item, request) =>
  new ApiItems(request).deleteItemByIdOrName(item.id, item.name));

test('Add an item', { tag: [...] }, async ({ pomItemsPage }) => {
  const name = `${RUN_PREFIX}item`;
  createdItem.name = name;                                   // BEFORE the create step
  createdItem.id = await pomItemsPage.stepAddItem(name);     // once known
  // ...
});
```

Record the **name before** the create step (if the step fails after the backend created the object, the hook can
still find it by name) and the **ID once known** (deleting by ID is exact and faster).

### Several objects, or objects shared by a serial suite

```typescript
const createdItems = new Map<string, string | undefined>();   // name → id

test.afterEach(async ({ apiItems }) => {
  for (const [name, id] of createdItems) {
    await runCleanup(`delete item "${name}"`, () => apiItems.deleteItemByIdOrName(id, name));
  }
  createdItems.clear();
});
```

Use `test.afterAll` for objects shared across a serial suite. Delete in reverse dependency order (children first).

### `RUN_PREFIX`

`RUN_PREFIX` (`src/utils/common.ts`, e.g. `E2E.a3k9.`) is generated once per runner process. Prefix every name a
test creates with it: names are unique across parallel runs, logs are easy to correlate, and a periodic sweeper can
delete leftovers (`E2E.*` older than a day) when a runner was killed before its hooks ran.

---

## Waiting and Timing

Most flakiness comes from interacting with the page before it is ready, or from tests that do not wait for the
backend. The rules below remove it.

### 1. Trust auto-waiting

Actions (`click`, `fill`, `check`…) wait for the element to be attached, visible, stable, enabled and receiving
events. Web-first assertions (`expect(locator).toBeVisible()`, `toHaveText`, `toHaveURL`…) retry until they pass.

```typescript
// ❌ Redundant
await expect(this.btnSave).toBeVisible();
await expect(this.btnSave).toBeEnabled();
await this.btnSave.click();

// ✅ click() already waits
await this.btnSave.click();
```

Use explicit assertions to **verify an outcome**, not to precede an action. Never assert on a snapshot value
(`expect(await locator.isVisible()).toBe(true)` or `expect(await locator.textContent())...`) — it does not retry.

### 2. Wait for `data-loading` to flip

Elements that expose a `data-loading` attribute are `"true"` while their data is being fetched and re-render when
it arrives. Interacting before that discards the interaction. Wait first:

```typescript
await waitForLoaded(this.tableItems);          // src/pom/common.ts
// same as: await expect(this.tableItems).toHaveAttribute('data-loading', 'false');
await this.btnExpand.click();
```

If your frontend has no such attribute, ask for one on data-driven components (tables, lists, dashboards) — it is
the cheapest way to make tests deterministic.

### 3. Wait for the request an action triggers

Register the listener **before** the action, await it **after**:

```typescript
const responsePromise = this.page.waitForResponse(
  r => r.url().includes(ApiPath.ITEMS) && r.request().method() === 'POST');
await this.btnSave.click();
const response = await responsePromise;
expect(response.status(), `Create item failed: HTTP ${response.status()}`).toBe(201);
```

For search boxes: `waitForSearchResponse(page, ApiPath.ITEMS, () => this.inputSearch.fill(name))`. Asserting the
status gives a precise error ("HTTP 500") instead of a vague "element not found" later.

### 4. Poll with `expect.toPass` / `expect.poll`, never with `waitForTimeout`

```typescript
// Something that becomes true eventually (backend job, email, export)
await expect.poll(async () => (await apiItems.getItem(id)).status, { timeout: 60_000 }).toBe('ready');

// Time-based codes (TOTP changes every 30 s): retry the whole attempt
await expect(async () => {
  await this.inputOtp.fill(genOtpCodeFromB32Seed(seed));
  await this.btnVerify.click();
  await expect(this.inputOtp).toBeHidden({ timeout: 4_000 });
}).toPass({ timeout: 45_000, intervals: [1_000] });
```

`page.waitForTimeout()` is a code smell; when it is genuinely unavoidable (a known animation with no observable end
state) leave a comment explaining why.

### 5. Timeouts

- Use `EXPECT_TIMEOUT` / `TEST_TIMEOUT` from `constants.ts`; don't hardcode durations in POMs.
- A test that legitimately needs longer calls `test.setTimeout(N)` with a comment; only tests over 5 minutes get
  `@slow` / `test.slow()`.
- A backend wait that times out is a **real failure** (slow environment) — report it, don't paper over it with
  retries or larger timeouts.

### 6. Long-running logs or consoles

When polling text that grows (a log panel, a console), read `textContent()` and search with `indexOf(text, offset)`
from the last match position — `innerText()` depends on CSS layout and wrapping and makes line-based tracking flaky.

---

## Utility Functions

| Function | File | Purpose |
|---|---|---|
| `RUN_PREFIX` | `utils/common.ts` | Per-run prefix for created object names |
| `genRandomString(n)` | `utils/common.ts` | Random alphanumeric string, starts with a letter |
| `genEmailAddress(suffix?)` | `utils/common.ts` | Unique plus-addressed email on the test inbox (`TEST_EMAIL_USER` / `TEST_EMAIL_DOMAIN`) |
| `genOtpCodeFromHexSeed(seed)` / `genOtpCodeFromB32Seed(seed)` | `utils/common.ts` | Current 6-digit TOTP code |
| `getFormattedFutureDate(days)` | `utils/common.ts` | "March 3rd, 2027" |
| `getUrlFromEmail(email, opts)` | `utils/gmail.ts` | First URL of an email sent by the app (Gmail API) |
| `compareFiles(expected, actual)` | `utils/fileCompare.ts` | Compare JSON/YAML/CSV exports (expected ⊆ actual), `<DONTCARE>` wildcards |
| `closeAlertMessage(page, text)` | `pom/common.ts` | Assert a toast and close it |
| `waitForSearchResponse(page, endpoint, action)` | `pom/common.ts` | Run an action and await its GET request |
| `waitForLoaded(locator)` | `pom/common.ts` | Wait for `data-loading="false"` |
| `escapeRegex(str)` | `pom/common.ts` | Escape a string for `new RegExp` (URLs!) |
| `runCleanup` / `registerCleanup` | `utils/cleanup.ts`, `utils/registerCleanup.ts` | Safe teardown |

```typescript
const email = genEmailAddress();             // qa+QA.k3j9x2a@example.com
const otp = genOtpCodeFromB32Seed(seed);      // '123456'
await closeAlertMessage(page, 'Item created');
```

**Where to add a new utility**
- used by POMs only → `src/pom/common.ts`;
- general purpose → `src/utils/common.ts`;
- a separate concern (a third-party integration, a file format) → a new file in `src/utils/`.

Extract a utility once logic is used in three places or is non-trivial (encoding, polling, parsing). Document it
with a JSDoc comment and an `@example`; add a unit test in `src/tests/unit/` when it has edge cases.

---

## Logging

`src/utils/logging.ts` — re-exported from `utils/common.ts`:

```typescript
import { log, logWarn, logError } from '../../utils/common';

log('Creating item via API');                    // console only
log(`Created item ${id}`, this.testInfo);       // console + attached to the HTML report
logWarn('Fallback path used', this.testInfo);
logError('Unexpected payload', this.testInfo);
```

- Console output is **suppressed in CI** unless `VERBOSE=true`; pass `testInfo` for anything you need to see in a
  CI report.
- ✅ Log state changes, created IDs, API failures in helpers, values a failure investigation needs (OTP attempts…).
- ❌ Don't log every action (steps already show them), and never log secrets (passwords, tokens, cookies).

---

## Visual Tests

Visual regression tests live in `src/tests/visual/{feature}/*.visual.spec.ts`, use `toHaveScreenshot()` with names
from a `SNAPSHOTS` constant, are tagged `@type:visual` (no `@level`), and compare against baselines committed in
`src/snapshots/`. Baselines must be generated in the same Linux Playwright Docker image CI uses. See
**[visual-testing.md](visual-testing.md)** — the example is `src/tests/visual/example/todo-empty.visual.spec.ts`.

```bash
npm run visual:check      # SNAPSHOTS constants vs toHaveScreenshot() calls vs PNGs on disk
```

---

## Code Generation (Recorder)

```bash
npm run codegen
```

Opens the app for the current `ENV` in a browser with the Playwright recorder, **already logged in** (reuses the
saved session, or logs in and saves it). Use the recorder to discover locators and flows — then move them into a
POM: generated code is a draft, not a test (it has no steps, no verifications, no cleanup).

The locator picker in `npx playwright test --ui` and the inspector (`--debug`) are handy for single locators.

---

## Linting and Type Checking

```bash
npm run lint          # ESLint with the Playwright plugin (no focused tests, floating promises, …)
npm run typecheck     # tsc --noEmit
```

Fix lint errors before pushing. The most common real bug it catches is a **missing `await`** on an action or
assertion — the test then passes or fails at random.

`playwright/expect-expect` treats a call to a POM `step*` method as the assertion, since that is where the
checks live. `console.log` is allowed in `src/scripts/`, the logger, the console reporter, and the setup
project — those lines have to show up in CI, where `log()` stays quiet unless `VERBOSE=true`.

---

## Anti-Patterns to Avoid

### ❌ 1. Explicit waits before auto-waiting actions
```typescript
await this.page.waitForTimeout(1000);   // ❌
await this.btnSave.click();             // ✅ waits by itself
```

### ❌ 2. Hardcoded URLs
```typescript
await page.goto('https://qa.example.com/items');   // ❌
await page.goto(BASE_URL + PagePath.ITEMS);        // ✅
```

### ❌ 3. Locators in spec files
```typescript
await page.getByRole('button', { name: 'Save' }).click();   // ❌ in a spec
await pomItemsPage.stepSave();                               // ✅
```

### ❌ 4. Direct POM instantiation in (non-serial) tests
```typescript
test('...', async ({ page }) => { const p = new ItemsPage(page); });   // ❌
test('...', async ({ pomItemsPage }) => { ... });                      // ✅
```

### ❌ 5. Cleanup inside the test
```typescript
try { /* test */ } finally { await apiItems.deleteItem(id); }   // ❌ skipped on timeout, can fail the test
// ✅ registerCleanup / afterEach + runCleanup
```

### ❌ 6. Swallowing errors
```typescript
try { await this.btnSave.click(); } catch { }   // ❌ hides the real failure
await this.btnSave.click();                     // ✅ let it fail with a precise message
```

### ❌ 7. Business decisions or test-specific branches in shared POMs
```typescript
async stepAddItem(name: string, isSpecialCase: boolean) { if (isSpecialCase) { ... } }   // ❌
async stepAddItem(name: string) { ... }                                                 // ✅
async stepAddItemFromTemplate(name: string, template: string) { ... }                   // ✅ separate method
```

### ❌ 8. Tests that depend on each other or on pre-existing data
Each test creates what it needs (via the UI if that is what it tests, via the API otherwise) and deletes it. Never
rely on "the item created by the previous test" outside a serial suite, nor on data someone created by hand.

### ❌ 9. Retrying to hide slowness
Raising `retries` or timeouts to make a slow backend "pass" hides a real problem. Fix the wait condition, or report
the slowness.

### ❌ 10. Conditional UI handled with `isVisible()` races
```typescript
if (await banner.isVisible()) { ... }   // ⚠️ snapshot check — the banner may appear 50 ms later
```
Prefer making the state deterministic (disable the banner via a cookie/local storage in setup). If it is truly
optional, wait for the page to be loaded first and document it.

---

## Code Examples

### Example 1 — simple test
```typescript
import { test } from '../../../fixtures/baseTest';

test('Add, complete and clear todos', {
  tag: ['@level:critical', '@smoke', '@fg:example', '@fmap:f01t001', '@tid:0001'],
}, async ({ pomTodoPage }) => {
  await pomTodoPage.goto();
  await pomTodoPage.stepAddTodo(`${RUN_PREFIX}buy milk`);
  await pomTodoPage.stepValidateItemsLeft(1);
});
```

### Example 2 — API setup, UI under test, safe cleanup
```typescript
const createdItem = registerCleanup('item', (item, request) =>
  new ApiItems(request).deleteItemByIdOrName(item.id, item.name));

test('Rename an item', { tag: ['@level:high', '@fg:items', '@fmap:f03t003'] }, async ({ apiItems, pomItemsPage }) => {
  const name = `${RUN_PREFIX}rename-me`;
  createdItem.name = name;
  createdItem.id = (await apiItems.createItem(name)).id;   // setup through the API — not what we test

  await pomItemsPage.goto();
  await pomItemsPage.stepRenameItem(name, `${name}-renamed`);   // the UI flow under test
  createdItem.name = `${name}-renamed`;
});
```

### Example 3 — logged-out test
```typescript
test.use({ storageState: { cookies: [], origins: [] } });

test('Login rejected with a wrong password', { tag: [...] }, async ({ pomLoginPage, envEmail }) => {
  await pomLoginPage.goto();
  await pomLoginPage.stepLoginExpectingError(envEmail, 'definitely-not-the-password');
});
```

### Example 4 — reading an email sent by the app
```typescript
const email = genEmailAddress();
const sentAt = Date.now();
await pomSignupPage.stepSignup(email, password);
const confirmUrl = await getUrlFromEmail(email, { subjectFilter: 'Confirm your email', afterTimestamp: sentAt });
await page.goto(confirmUrl);
```

### Example 5 — comparing an exported file
```typescript
const download = await pomItemsPage.stepExportItems();          // returns the saved file path
const result = compareFiles(AssetFile.EXPECTED_EXPORT, download);
expect(result.match, result.differences.join('\n')).toBe(true);
```

### Example 6 — dynamic rows
```typescript
// POM
row(name: string): Locator {
  return this.tableRows.filter({ hasText: name });
}

async stepDeleteItem(name: string) {
  await test.step(`Delete item "${name}"`, async () => {
    await this.row(name).getByRole('button', { name: 'Delete' }).click();
    await this.dialogConfirm.getByRole('button', { name: 'Delete' }).click();
    await closeAlertMessage(this.page, 'Item deleted');
    await expect(this.row(name)).toHaveCount(0);
  });
}
```

---

## Quick Reference

### Commands
```bash
npm test                                   # all tests
npx playwright test <file>:<line> --debug  # debug one test
npx playwright test --grep "@smoke"        # by tag
npx playwright show-report                 # last HTML report
npm run tests:validation                   # tags, @tid assignment, distribution, CI coverage
npm run visual:check                       # visual baselines integrity
npm run codegen                            # recorder, logged in
npm run clean:auth                         # force a new login
npm run lint && npm run typecheck
```

### Imports
```typescript
import { test, expect, type Page, type Locator } from '../../../fixtures/baseTest';
import { BASE_URL, PagePath, ApiPath } from '../../../pom/urls';
import { EXPECT_TIMEOUT, AssetFile } from '../../../pom/constants';
import { closeAlertMessage, waitForLoaded, escapeRegex } from '../../../pom/common';
import { RUN_PREFIX, genEmailAddress, genRandomString, log } from '../../../utils/common';
import { runCleanup } from '../../../utils/cleanup';
import { registerCleanup } from '../../../utils/registerCleanup';
```

### File naming
- Specs: `src/tests/e2e/{feature}/{name}.spec.ts`; visual: `src/tests/visual/{feature}/{name}.visual.spec.ts`
- POMs: `src/pom/{feature}/{pageName}.ts` (camelCase class file, `PascalCase` class)
- API clients: `src/api/api{Resource}.ts`

### Checklist — new POM
- [ ] Constructor `(page, testInfo?)`, locators `readonly`, no assertions in it
- [ ] `goto()` that navigates and verifies the URL
- [ ] `step*` methods (`@step` for static labels, `test.step` for dynamic ones), each ending with a verification
- [ ] Backend waits (`waitForResponse`, `data-loading`) where the UI depends on data
- [ ] Routes in `PagePath`, endpoints in `ApiPath`, timeouts from `constants.ts`
- [ ] Fixture added in `pomFixtures.ts`

### Checklist — new test
- [ ] In `src/tests/e2e/{feature}/`, imports from `fixtures/baseTest`
- [ ] Test plan comment at the top
- [ ] Tags: `@level`, `@fg`, `@fmap` (+ optional ones); run `npm run tests:validation` for the `@tid`
- [ ] Issue annotation when there is one
- [ ] No locators, no hardcoded URLs or timeouts
- [ ] Created objects named with `RUN_PREFIX` and deleted via `registerCleanup` / `afterEach` + `runCleanup`
- [ ] Independent of other tests and of pre-existing data
- [ ] CI job exists for the feature group (the validator tells you)
- [ ] Passes locally several times in a row (`--repeat-each=5`) before pushing

---

## Getting Help

- `CLAUDE.md` — conventions in short form
- [test_strategy.md](test_strategy.md) — what to test at which level
- [gitlab-ci.md](gitlab-ci.md) — pipeline stages, variables, schedules
- [visual-testing.md](visual-testing.md) — visual regression
- [fmap-confluence-sync.md](fmap-confluence-sync.md) — feature map on Confluence
- Playwright docs: <https://playwright.dev/docs/intro> · best practices: <https://playwright.dev/docs/best-practices>
