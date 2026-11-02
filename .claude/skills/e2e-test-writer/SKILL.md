---
name: e2e-test-writer
description: >
  How to write new frontend E2E tests for this repository (Playwright + TypeScript + Page Object
  Model, created from the e2e-tests template). Use this skill whenever the user asks to add a new
  test, create a new POM class, test a new frontend feature, add a new fixture or API client, or
  extend the Playwright test suite in any way. Also trigger when the user says things like "write a
  test for X", "add a Playwright test for this page", "create a POM for Y", "how do I test Z in the
  UI", "automate this test case", or "test this feature end-to-end". Even if the user just says "new
  test" or describes a frontend flow — use this skill.
---

# Writing Frontend E2E Tests (Playwright + TypeScript)

This repo tests a web application with Playwright. Automation is separated from tests via the Page
Object Model (POM). Every new test flows through: POM class → fixture registration (if needed) →
test file. Don't embed locators or raw page actions directly inside test files.

## Step 0 — Read the project specifics

Before writing anything, read the `## Project Specifics` section of the root `CLAUDE.md`. This skill
never hardcodes project facts; it takes them from there:

| Field | Used for |
|---|---|
| **App name / short description** | Understanding what the app does; wording test titles |
| **Environments** | Which `ENV` values exist (URLs live in `.env` as `BASE_URL_{ENV}` / `API_URL_{ENV}`) |
| **Feature groups** (`@fg` values and their spec folders) | Choosing `@fg` and where the spec file goes |
| **Feature map (`@fmap`) source of truth** | Finding `@fmap` IDs (see "Test Tags") |
| **Frontend test-ID reference** | Checking which `data-testid` values exist before writing locators |
| **Issue tracker** | The `issue` annotation URL on each test |
| **Domain glossary** | Using the product's own terms in POM names, step labels and test titles |

If a field you need still says `TODO`, ask the user for the value (and suggest they fill it in
`CLAUDE.md`) instead of guessing. Also read the rest of `CLAUDE.md` — its rules win over this skill
if they ever disagree.

## Architecture Overview

```
src/
├── pom/              # Page Object Model classes (locators + step methods)
│   ├── constants.ts  # Environments enum, fromEnvGet* helpers, EXPECT_TIMEOUT/TEST_TIMEOUT, AssetFile
│   ├── urls.ts       # BASE_URL, API_URL, PagePath (frontend routes), ApiPath (backend endpoints)
│   ├── common.ts     # @step decorator, escapeRegex, closeAlertMessage, waitForSearchResponse, waitForLoaded
│   ├── authentication/loginPage.ts  # used by the setup project to log in once
│   ├── example/todoPage.ts          # canonical example POM (template demo)
│   └── {feature}/    # Feature-specific pages
├── api/              # API clients for setup data and teardown
│   ├── apiClient.ts  # ApiClient base class (base URL, auth, API_TIMEOUT)
│   └── apiItems.ts   # Example client (findItemsByName, deleteItemByIdOrName)
├── tests/
│   ├── auth.setup.ts # Runs once per machine to authenticate
│   ├── e2e/          # Functional test files (*.spec.ts)
│   │   └── {feature}/
│   ├── visual/       # Visual regression tests — separate from functional tests
│   │   └── {feature}/
│   └── unit/         # Unit tests for the framework's own helpers (`unit` project)
├── snapshots/        # Baseline PNG files for visual tests — committed to git
│   └── visual/
│       └── {feature}/
├── fixtures/
│   ├── baseTest.ts       # Composes all fixtures — always import test/expect from here
│   ├── envFixtures.ts    # Environment fixtures (envEnvironment, envEmail, envPassword)
│   ├── pomFixtures.ts    # POM fixtures (page objects)
│   └── apiFixtures.ts    # API fixtures (API clients)
├── assets/           # Static test files (uploads, expected exports)
│   └── {feature}/
├── scripts/          # tests:validation, visual:check, codegen, Confluence sync, pipeline analysis
└── utils/
    ├── common.ts          # RUN_PREFIX, genRandomString, genEmailAddress, genOtpCode*, getFormattedFutureDate
    ├── cleanup.ts         # runCleanup()
    ├── registerCleanup.ts # registerCleanup() — afterEach teardown for one created object
    ├── logging.ts         # log, logWarn, logError
    ├── auth.ts            # Session file utilities
    └── gmail.ts           # getUrlFromEmail() — reads emails sent by the app
```

The canonical example is `src/pom/example/todoPage.ts` + `src/tests/e2e/example/todo.spec.ts`
(simple test). `src/tests/e2e/authentication/login.spec.ts` shows a test that starts logged out.

Test files **only** import from fixtures, pom, api and utils. They never define locators —
no `page.locator()`, `page.getByRole()`, `page.getByTestId()`, or any `page.getBy*()`
call in spec files. All locators live in POM classes.

---

## Step-by-Step: Adding a New Test

### 1. Create or extend a POM class (`src/pom/{feature}/{page}.ts`)

Every page is a TypeScript class. The constructor defines locators; methods prefixed with
`step` perform actions and verify outcomes. The constructor signature is always
`(page: Page, testInfo?: TestInfo)` — `this.testInfo` is what makes the `@step` decorator produce a
named report step (without it the method runs un-wrapped).

```typescript
import { expect, type Locator, type Page, type TestInfo, test } from '@playwright/test';
import { BASE_URL, PagePath } from '../urls';
import { closeAlertMessage, escapeRegex, step } from '../common';

export class ItemsPage {
  readonly page: Page;
  readonly testInfo?: TestInfo;

  // Locators — defined once in the constructor
  readonly btnSave: Locator;
  readonly inputName: Locator;
  readonly tableRows: Locator;

  constructor(page: Page, testInfo?: TestInfo) {
    this.page = page;
    this.testInfo = testInfo;

    // Prefer getByRole > getByTestId > getByLabel/getByPlaceholder > locator
    this.btnSave = page.getByRole('button', { name: 'Save', exact: true });
    this.inputName = page.getByTestId('item-name-input');   // data-testid attribute
    this.tableRows = page.locator('table tbody tr');
  }

  async goto() {
    await this.page.goto(BASE_URL + PagePath.ITEMS);
    await expect(this.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.ITEMS)));
  }

  // Static step label → use the @step decorator
  @step('Save item')
  async stepSaveItem() {
    await this.btnSave.click();
    await closeAlertMessage(this.page, 'Item saved successfully.');
  }

  // Dynamic step label (includes a runtime value) → use test.step()
  async stepCreateItem(name: string) {
    await test.step(`Create item "${name}"`, async () => {
      await this.inputName.fill(name);
      await this.btnSave.click();
      await closeAlertMessage(this.page, 'Item created successfully.');
    });
  }
}
```

**Locator priority:**
1. `getByRole('button'/'textbox'/'option'/..., { name: '...', exact: true })` — most resilient
2. `getByTestId('data-testid-value')` — check the **Frontend test-ID reference** (Project Specifics)
   for the exact value. `getByTestId` matches `data-testid` unless `testIdAttribute` is changed in
   `playwright.config.js`
3. `getByLabel('...')` / `getByPlaceholder('...')` — for form inputs
4. `page.locator('css selector')` — last resort for complex selectors

If the element you need has no accessible name and no test ID, say so to the user: asking the
frontend team for a `data-testid` is often better than a brittle CSS selector.

**Nested components** — add inner classes for forms/modals within a page:

```typescript
export class ItemsPage {
  readonly formAddItem: FormAddItem;

  constructor(page: Page, testInfo?: TestInfo) {
    // ...
    this.formAddItem = new FormAddItem(page, testInfo);
  }
}

class FormAddItem {  // private to the file — not exported
  readonly page: Page;
  readonly testInfo?: TestInfo;
  readonly inputName: Locator;

  constructor(page: Page, testInfo?: TestInfo) {
    this.page = page;
    this.testInfo = testInfo;
    this.inputName = page.getByTestId('add-item-name-input');
  }

  async stepFillAndSubmit(...) { ... }
}
```

**PagePath / ApiPath** — add new routes and endpoints to `src/pom/urls.ts`. Never inline URL strings
in POMs or specs. Use `:param` placeholders for dynamic segments and replace them at runtime:

```typescript
export enum PagePath {
  HOME = '/',
  ITEMS = '/items',
  ITEM = '/items/:itemId',
  // ...existing routes
}

export enum ApiPath {
  ITEMS = '/items/',
}

// usage
await this.page.goto(BASE_URL + PagePath.ITEM.replace(':itemId', itemId));
```

**Generating a first draft of locators:** `npm run codegen` opens the Playwright recorder already
logged in. Use its output as raw material only — move every locator into the POM and rename it.

---

### 2. Register the fixture (`src/fixtures/pomFixtures.ts`)

POM fixtures are defined in `src/fixtures/pomFixtures.ts`. Add the import, interface entry,
and fixture definition — this lets tests receive the POM as a parameter without instantiating
it manually.

```typescript
// 1. Import the class
import { ItemsPage } from '../pom/items/itemsPage';

// 2. Add to the PomFixtures interface
export interface PomFixtures {
  // ...existing
  pomItemsPage: ItemsPage;
}

// 3. Add to the pomFixtures object
export const pomFixtures: Parameters<typeof import('@playwright/test').test.extend<PomFixtures>>[0] = {
  // ...existing
  pomItemsPage: async ({ page }, use, testInfo) => {
    await use(new ItemsPage(page, testInfo));
  },
};
```

No changes needed in `baseTest.ts` — it already spreads `...pomFixtures` into the final
`test.extend()` call. API clients follow the same pattern in `src/fixtures/apiFixtures.ts`
(constructor `(request, page)` — see "API clients" below).

Skip this step if you're only writing a serial test that instantiates POMs directly (shared state
between steps makes fixture injection awkward — see the serial example below).

---

### 3. Write the test file (`src/tests/e2e/{feature}/{test-name}.spec.ts`)

The `{feature}` folder is the one listed for the test's `@fg` value under **Feature groups** in
Project Specifics.

**Always** import `test` and `expect` from the fixtures, not from `@playwright/test`:

```typescript
import { test, expect } from '../../../fixtures/baseTest';
```

Start the file with a short "Test plan — features exercised" comment (see `todo.spec.ts`).

#### Simple test (uses fixtures, reuses saved auth session)

```typescript
import { test, expect } from '../../../fixtures/baseTest';
import { BASE_URL, PagePath } from '../../../pom/urls';
import { escapeRegex } from '../../../pom/common';
import { RUN_PREFIX } from '../../../utils/common';

/*
 * Test plan — features exercised
 * ─────────────────────────────
 *  Items
 *    • Create an item
 */

test('Create a new item via UI', {
  tag: ['@level:high', '@fg:items', '@fmap:f05t001'],
  annotation: [{ type: 'issue', description: '<issue tracker URL>/PROJ-123' }],
}, async ({ pomItemsPage }) => {
  await pomItemsPage.goto();
  await pomItemsPage.stepCreateItem(`${RUN_PREFIX}My Test Item`);
  await expect(pomItemsPage.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.ITEMS)));
});
```

The `issue` annotation points at the ticket in the **Issue tracker** from Project Specifics. Leave
out `@tid` — `npm run tests:validation` assigns it.

#### Test that bypasses saved auth (runs without logged-in state)

```typescript
test.use({ storageState: { cookies: [], origins: [] } });

test('Login using credentials', { tag: ['@level:critical', '@fg:authentication', '@fmap:f02t001'] },
  async ({ pomLoginPage, envEmail, envPassword }) => {
    await pomLoginPage.goto();
    await pomLoginPage.stepLoginUsingCredentials(envEmail, envPassword);
  }
);
```

#### Multi-step serial test (stateful flow — steps depend on each other)

Use `test.describe.configure({ mode: 'serial' })` when tests share state (e.g. invite a user,
then set up 2FA for them, then log in as that user). The structure has three layers:

1. **File top** — the test-plan comment, then all imports, then module-level constants and shared
   `let` variables
2. **`test.describe.configure`** — placed before the describe block, not inside it
3. **Inside the describe** — `beforeAll` for env values, `beforeEach` for per-test setup,
   then numbered tests

The POM classes below (`UsersPage`, `ProfilePage`) are illustrative — use the project's real ones.

```typescript
/*
 * Test plan — features exercised
 * ─────────────────────────────
 *  Users
 *    • Invite a user and accept the invitation by email
 *    • Enable 2FA for the new user
 *    • Log in as the new user with 2FA
 */

import { expect, test } from '../../../fixtures/baseTest';
import { genEmailAddress, genOtpCodeFromB32Seed } from '../../../utils/common';
import { getUrlFromEmail } from '../../../utils/gmail';
import { BASE_URL, PagePath } from '../../../pom/urls';
import { escapeRegex } from '../../../pom/common';
import { LoginPage } from '../../../pom/authentication/loginPage';
import { UsersPage } from '../../../pom/users/usersPage';
import { ProfilePage } from '../../../pom/users/profilePage';

// Module-level constants — computed once, shared across all tests in the file
const newUserEmail: string = genEmailAddress();

// Shared mutable state — set during earlier tests, read by later tests
let adminEmail: string = '';
let newUserPassword: string = '';
let otpSeed: string = '';

// serial: runs tests in this describe in sequence on the same worker.
// If a test fails, subsequent tests are skipped (without retry).
test.describe.configure({ mode: 'serial' });

test.describe('Invite a user and log in with 2FA', {
  tag: ['@level:critical', '@fg:users', '@fmap:f03t001', '@fmap:f03t004'],
  annotation: [{ type: 'issue', description: '<issue tracker URL>/PROJ-123' }],
}, () => {

  // Use beforeAll to capture fixture values into module-level shared vars.
  // Fixtures like envEmail are per-test, so this is the right place to save them.
  test.beforeAll(async ({ envEmail }) => {
    adminEmail = envEmail;
  });

  // Use beforeEach for per-test setup (e.g. permissions needed every test)
  test.beforeEach(async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read']);
  });


  test('1) Invite the user and accept the invitation', async ({ page }, testInfo) => {
    const pomUsers = new UsersPage(page, testInfo);
    const invitedAt = Date.now();

    await pomUsers.goto();
    await pomUsers.formInviteUser.stepInvite(newUserEmail);

    const invitationUrl = await getUrlFromEmail(newUserEmail, { subjectFilter: 'invited', afterTimestamp: invitedAt });
    await page.context().clearCookies();  // always clear before switching accounts
    newUserPassword = await pomUsers.stepAcceptInvitation(invitationUrl);
  });


  test('2) Enable 2FA for the new user', async ({ page }, testInfo) => {
    const pomProfile = new ProfilePage(page, testInfo);
    otpSeed = await pomProfile.stepEnable2fa();
  });


  test('3) Log in as the new user with 2FA', async ({ page }, testInfo) => {
    const pomLogin = new LoginPage(page, testInfo);

    await page.context().clearCookies();
    await pomLogin.goto();
    await pomLogin.stepLoginUsingCredentials(newUserEmail, newUserPassword);
    await pomLogin.stepEnterOtpCode(genOtpCodeFromB32Seed(otpSeed));

    await expect(page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.HOME)));
  });

});
```

Key conventions for serial tests:
- **Numbered names** (`1) ...`, `2) ...`) make the sequence obvious in reports
- **Tags on `describe`**, not on individual tests — the whole suite shares one level/feature
- **POM classes instantiated inside each test** with `new MyPage(page, testInfo)` — fixtures can't
  carry state between tests
- **`clearCookies()` before every account switch** — ensures no session bleed between users
- **Module-level constants** (`genEmailAddress()`, `fromEnvGet*()`) — computed at module level, not
  inside `beforeAll`, because they don't need async or fixtures
- Objects created across the suite are deleted in `test.afterAll` (see "Cleaning Up Test Data")

---

## Available Fixtures

Import from `../../../fixtures/baseTest` and destructure from the test function arguments. The lists
below are the template's starting set — always read the fixture files for the current list before
writing a test, and reuse what's there.

### Environment fixtures (`envFixtures.ts`)

| Fixture | Type | Description |
|---|---|---|
| `envEnvironment` | `Environments` | Active environment (`ENV` — one of the `Environments` enum keys) |
| `envEmail` | `string` | Test user email (`USER_EMAIL`) |
| `envPassword` | `string` | Test user password (`USER_PASSWORD`) |

### POM fixtures (`pomFixtures.ts`)

| Fixture | Type | Description |
|---|---|---|
| `page` | `Page` | Enhanced Playwright page (attaches the page HTML to the report on failure) |
| `pomLoginPage` | `LoginPage` | Login via email/password — used by `auth.setup.ts` |
| `pomTodoPage` | `TodoPage` | Example POM for the template's demo app (delete when the first real POM exists) |
| `pom{Page}` | `{Page}` | One per POM class you add |

### API fixtures (`apiFixtures.ts`)

| Fixture | Type | Description |
|---|---|---|
| `apiItems` | `ApiItems` | Example API client (replace with the app's resources) |
| `api{Resource}` | `Api{Resource}` | One per API client you add |

---

## API clients (`src/api/`)

API clients are for **test data setup and teardown** — never to replace the UI flow under test.
Each one extends `ApiClient` (`src/api/apiClient.ts`), which gives it:
- the API base URL (`API_URL_{ENV}`, falling back to `BASE_URL_{ENV}`);
- auth: `Authorization: Bearer $API_TOKEN` when `API_TOKEN` is set, otherwise the browser session
  cookies through `page.request` when a `page` was passed to the constructor;
- `get/post/patch/delete(path)` helpers with `API_TIMEOUT` (30 s). An API call slower than that is a
  real failure (slow backend), not something to retry.

```typescript
import { ApiClient } from './apiClient';
import { ApiPath } from '../pom/urls';
import { log, logWarn } from '../utils/logging';

export class ApiOrders extends ApiClient {
    async createOrder(name: string): Promise<string> {
        const response = await this.post(ApiPath.ORDERS, { name });
        if (!response.ok()) {
            throw new Error(`POST ${ApiPath.ORDERS} failed with ${response.status()}: ${await response.text()}`);
        }
        return (await response.json()).id;
    }
}
```

Register it in `apiFixtures.ts` (`apiOrders: async ({ request, page }, use) => use(new ApiOrders(request, page))`).
Backend paths go in `ApiPath` like everything else. Setup helpers may throw (a failed precondition
should fail the test); cleanup helpers never throw (see below).

---

## Key Constants and Utilities

### Environment helpers and timeouts (`src/pom/constants.ts`)

```typescript
import { Environments, fromEnvGetEnvironment, EXPECT_TIMEOUT, TEST_TIMEOUT, AssetFile } from '../../../pom/constants';

fromEnvGetEnvironment()   // Environments.QA | STG | PROD … (the keys of the Environments enum)
EXPECT_TIMEOUT            // shared expect/action timeout — use it in POMs instead of hardcoded durations
TEST_TIMEOUT              // per-test default (slower environments get double)
```

Add project enums (roles, statuses, plan names…) to `constants.ts` when several POMs or tests need
them; use the **Domain glossary** terms for their names.

### Asset files (`AssetFile`)

`AssetFile` is a `const` object (not an enum, since paths are computed at runtime) that maps
every static file under `src/assets/` to its absolute path. Use it whenever a test needs to
upload a local file or compare against an expected file.

```typescript
import { AssetFile } from '../constants';  // from a POM in src/pom/{feature}/

// Pass the resolved path to a POM step that calls setInputFiles on the locator
await this.inputImportFile.setInputFiles(AssetFile.ITEMS_IMPORT_CSV);
```

Keys follow the pattern `{CONTEXT}_{TYPE}_{NAME}`, e.g. `ITEMS_IMPORT_CSV` →
`src/assets/items/import.csv`. When adding a new asset file, drop it under `src/assets/{feature}/`
and add the corresponding key to `AssetFile` in `src/pom/constants.ts`.

### URL assertion pattern

```typescript
import { BASE_URL, PagePath } from '../../../pom/urls';
import { escapeRegex } from '../../../pom/common';

// Use RegExp for flexible URL matching (handles trailing slashes, query params)
await expect(page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.ITEMS)));

// Multiple valid destinations
await expect(page).toHaveURL(
  new RegExp('^' + escapeRegex(BASE_URL) + `(${escapeRegex(PagePath.HOME)}|${escapeRegex(PagePath.ONBOARDING)})`)
);
```

### Utility functions (`src/utils/common.ts`)

```typescript
import { RUN_PREFIX, genEmailAddress, genOtpCodeFromB32Seed, genOtpCodeFromHexSeed, genRandomString,
         getFormattedFutureDate } from '../../../utils/common';

// Prefix of every object a test creates — unique per run ("E2E.a3k9."), so leftovers are traceable
const name = `${RUN_PREFIX}Items.My item`;

// Unique email for a new test user (plus-addressing on the test inbox, TEST_EMAIL_USER/TEST_EMAIL_DOMAIN)
const email = genEmailAddress();           // qa+QA.k3j9x2a@example.com
const email2 = genEmailAddress('admin');   // qa+QA.admin@example.com

// 6-digit TOTP code from a 2FA seed
const otp = genOtpCodeFromB32Seed('JBSWY3DPEHPK3PXP');   // seed from an otpauth:// URI
const otp2 = genOtpCodeFromHexSeed('b177911ca3d...');

// Random alphanumeric string (first char is always a letter)
const str = genRandomString(7);   // e.g. "a3bx2y1"

// A date N days ahead, formatted like "March 3rd, 2027"
const date = getFormattedFutureDate(30);
```

Emails sent by the app (invitations, confirmations, password resets) are read with
`getUrlFromEmail(email, { subjectFilter, afterTimestamp, maxWaitMs })` from `src/utils/gmail.ts`
(needs the `GMAIL_*` secrets). It returns the first URL in the email body.

Logging: `log` / `logWarn` / `logError` from `src/utils/logging.ts` — never `console.log` in tests or
POMs. Pass `testInfo` to also attach the message to the report (CI suppresses plain logs unless
`VERBOSE=true`).

### Common POM helpers (`src/pom/common.ts`)

```typescript
import { closeAlertMessage, escapeRegex, step, waitForLoaded, waitForSearchResponse } from '../common';

// After an action, wait for the toast and dismiss it
await closeAlertMessage(page, 'Item created successfully.');

// Pass an action timestamp when the toast might auto-dismiss before you reach it
const ts = Date.now();
await someButton.click();
await closeAlertMessage(page, 'Done.', ts);

// Run an action that triggers a search GET and wait for its 200 (avoids racing UI vs backend)
await waitForSearchResponse(page, ApiPath.ITEMS, async () => {
  await this.inputSearch.fill(name);
  await this.inputSearch.press('Enter');
});

// Wait for data-loading="false" before interacting with a data-dependent element
await waitForLoaded(this.btnExpand);
```

`closeAlertMessage` assumes a `toast` test ID with a close button — the template marks it
`TODO(template)`; check it matches the app before relying on it. Add new shared helpers to
`common.ts` only when two or more POMs need them.

---

## Test Tags

### Functional tests

Every functional test must have `@level`, `@fg` and `@fmap` (and gets `@tid` from the validator):

```typescript
tag: [
  '@level:critical',          // critical | high | medium | low — required
  '@fg:authentication',       // feature group — required
  '@fmap:f02t001',            // feature map link — required
]
```

Full tag reference:

| Tag | Required | Description |
|---|---|---|
| `@level:(critical\|high\|medium\|low)` | Yes* | Priority level. `critical` > `high` > `medium` > `low`. *Required on every functional test, `@release` included; never on visual tests |
| `@fg:{feature}` | Yes | Feature group — one of the **Feature groups** in Project Specifics |
| `@tid:{number}` | Yes | Unique 4-digit test ID (e.g. `@tid:0001`). Auto-assigned by `npm run tests:validation` |
| `@fmap:{id}` | Yes | Feature map link (e.g. `@fmap:f04t001`). Source of truth: **Feature map** in Project Specifics |
| `@smoke` | No | Quick tests that detect problems fast, regardless of priority level |
| `@release` | No | Release readiness checks |
| `@slow` | No | Only for tests that take **more than 5 minutes** (e.g. a long background job) |
| `@type:visual` | No | Visual regression test (see "Writing Visual Tests") |
| `@cycle:{year}.{number}` | No | Release cycle when the test was added (e.g. `@cycle:2026.4`) |

**`@fg` note:** reuse an existing feature group. Get the ones in use with
`grep -rhoE "@fg:[a-z_]+" src/tests | sort -u` and compare with Project Specifics. If a new one is
really needed, add it (and its folder) to Project Specifics, and add CI jobs for it if
`.gitlab-ci.yml` keys jobs by feature group.

**`@tid` note:** Don't manually assign `@tid` values — run `npm run tests:validation` and it
will auto-assign the next available ID to any test missing one (it also checks the other required
tags).

**`@fmap` note:** Always fetch the feature map fresh when adding or reviewing `@fmap` tags — the
page may change. If it's a Confluence page, read it with the Atlassian MCP tools
(`mcp__atlassian__getConfluenceContent` with the page URL or ID from Project Specifics). Whenever a
test's scope changes (steps added, removed or modified), verify: add missing `@fmap` tags and remove
any that no longer apply. Never invent an ID: if no row fits, tell the user. If the feature map is
"none", ask the user how they want `@fmap` filled. `npm run tests:confluence:dryrun` previews the
`@fmap` → `@tid` sync back to the page when the project uses it.

**`@slow` note:** a test that just needs more than the default budget gets
`test.setTimeout(N)` with a comment saying why — not `@slow` or `test.slow()`.

### Visual tests

Visual tests use a **different tag set** — `@level` is not used:

```typescript
tag: [
  '@fg:items',         // required — feature group (same values as functional)
  '@type:visual',      // required — keeps the test out of the functional runs
]
```

They also get `@tid` from `npm run tests:validation`, and an `@fmap` when a feature-map row fits.
The `@type:visual` tag is what keeps visual tests out of the functional CI jobs and routes them to
the visual ones. See "Writing Visual Tests" below.

---

## Capturing API Response Data in Step Methods

When a form submission triggers an API call and you need data from the response (e.g. the
created resource's `id`), register `waitForResponse` **before** the click, then check the status:

```typescript
async stepFillAndSubmit(name: string, confirm = true): Promise<string | undefined> {
    await this.inputName.fill(name);

    if (!confirm) {
        await this.btnCancel.click();
        return undefined;
    }

    const responsePromise = this.page.waitForResponse(
        resp => new URL(resp.url()).pathname.endsWith(ApiPath.ITEMS) && resp.request().method() === 'POST',
    );
    await this.btnConfirm.click();
    const response = await responsePromise;
    expect(response.ok(), `POST ${ApiPath.ITEMS} failed with ${response.status()}: ${await response.text()}`).toBe(true);
    return (await response.json()).id as string;
}
```

- Match against `new URL(resp.url()).pathname` instead of `resp.url()` — this strips query
  parameters, so patterns work regardless of query strings
- Match **URL and method**, then **assert** the status with the response body in the message.
  Filtering on `resp.ok()` inside the predicate turns a 400 into a confusing timeout. Only filter on
  `resp.ok()` when the flow legitimately sends a failing request first (e.g. a first submit that the
  backend rejects and the UI re-sends) — and add a comment saying so
- Filter by `resp.request().method()` when the URL alone isn't specific enough
- Do NOT anchor the end of a regex on the full URL — query params would break the match; anchor on
  the pathname if needed
- The URL fragment comes from `ApiPath`, never a string literal
- The step method returns `Promise<string | undefined>` — `undefined` for the cancel path

**Propagating the return value through `test.step()`** — `test.step()` returns whatever the
callback returns, so you can bubble values all the way up through nested step methods:

```typescript
async stepAddItem(name: string): Promise<string | undefined> {
    return test.step(`Add item "${name}"`, async () => {
        await this.btnAdd.click();
        const itemId = await this.formAddItem.stepFillAndSubmit(name);
        // ... other assertions ...
        return itemId;   // propagated out of test.step()
    });
}
```

In the test, capture and assert the returned ID:
```typescript
const itemId = await pomItemsPage.stepAddItem(name);
expect(itemId).toBeDefined();
// use itemId! below (non-null assertion is safe after toBeDefined())
```

---

## Cleaning Up Test Data (Teardown)

Every object a test creates (records, users, API keys, uploaded files, account settings, temp
files…) must be removed by an **after hook**, never by a `try/finally` inside the test.

**Why:** when a test hits its timeout, Playwright stops waiting for the test function, so a
`finally` block inside it never runs and the objects are left behind. `test.afterEach` /
`test.afterAll` always run — after a pass, a failure **and** a timeout — with their own timeout,
and the `page`/`request` fixtures are still available in `afterEach`.

Creating the object stays a **test step** (it's part of what the test verifies); only the
fallback deletion moves into the hook. UI delete steps that are part of the test scenario
stay in the test — the hook just guarantees nothing is left behind if the test never got there.

### The pattern

1. **Teardown state at module level** — what the hook needs to find the object again.
2. **Set the state in the test, right before the create step** — record the **name** first (we
   always know it), then the **ID** as soon as the step returns it.
3. **`test.afterEach` runs each deletion through `runCleanup()`** (`src/utils/cleanup.ts`), then
   resets the state for the next test.
4. **Delete by ID when the test captured it, otherwise by the name** used in the create step —
   the test can fail between submitting the form and reading the new ID.

Module-level state is safe even with `fullyParallel`: each worker is a separate process with its
own copy of the module, and the tests inside one worker run one at a time.

Name every created object with `RUN_PREFIX` plus a per-spec prefix, so leftovers can be traced back
to the spec that created them.

#### One object per test — `registerCleanup()`

`src/utils/registerCleanup.ts` does steps 1, 3 and 4 for you: it registers the `afterEach` and
returns the state object (`{ name?, id? }`) the test fills in.

```typescript
import { test } from '../../../fixtures/baseTest';
import { ApiItems } from '../../../api/apiItems';
import { RUN_PREFIX } from '../../../utils/common';
import { registerCleanup } from '../../../utils/registerCleanup';

const CLEANUP_PREFIX = RUN_PREFIX + 'Items.';

// Deletes the item the test created, even when the test fails or times out
const createdItem = registerCleanup('item', (item, request) =>
    new ApiItems(request).deleteItemByIdOrName(item.id, item.name));

test('Add an item', { tag: [/* ... */] }, async ({ pomItemsPage }) => {
    const itemName = CLEANUP_PREFIX + 'My item';

    await test.step('1. Create item', async () => {
        await pomItemsPage.goto();
        createdItem.name = itemName;                      // before: covers a failed submit
        createdItem.id = await pomItemsPage.stepAddItem(itemName);
    });

    await test.step('2. Validate and delete it through the UI', async () => {
        await pomItemsPage.stepDeleteItem(createdItem.id!);  // part of the scenario
    });
});
```

Call it at the top level of the file, or inside a `test.describe` to scope it to that block. For
an object type you clean up in many specs, a thin wrapper (e.g. `registerItemCleanup()` that calls
`registerCleanup` with the right helper) keeps specs short.

#### Several objects, or custom logic — write the hook

```typescript
import { runCleanup } from '../../../utils/cleanup';

// Teardown state: set by the test, so afterEach cleans up even when the test fails or times out
const createdItems = new Map<string, string | undefined>();   // name → id

test.afterEach(async ({ apiItems }) => {
    for (const [name, id] of createdItems) {
        await runCleanup(`delete item "${name}"`, () => apiItems.deleteItemByIdOrName(id, name));
    }
    createdItems.clear();
});
```

### `runCleanup(label, action, timeoutMs = 29_000)`

Wraps one teardown action so that **cleanup can never fail a test**:
- shows up in the report as a `[cleanup] <label>` step;
- an error, a `false` result, or an action that runs longer than `timeoutMs`, is logged with
  `logWarn` attached to the report (visible in CI, where plain logs are suppressed) and
  swallowed — the next `runCleanup` call still runs;
- extends the running hook's timeout by `timeoutMs`, so a slow cleanup can't become a
  "timeout exceeded while running afterEach" failure.

Call it once per object, so one failed delete doesn't skip the rest. When an action legitimately
needs longer than 29 s (several requests plus waiting for the delete to settle), pass a bigger
`timeoutMs`.

### API cleanup helpers

Cleanup helpers live in the API clients (`src/api/`). List the existing ones before writing a new
one: `grep -rnE "async (delete|disable|remove)\w*" src/api`. The template ships
`ApiItems.deleteItemByIdOrName(id?, name?)` as the reference implementation.

Every cleanup helper follows the same contract:
- **idempotent** — 404 / already gone / already disabled counts as success, so it's safe to call
  even when the test already deleted the object through the UI;
- logs failures with `logWarn` and **returns `false` when the cleanup did not happen** (API
  unreachable, delete refused), which `runCleanup` reports as a failed cleanup;
- never uses `expect` and never throws on HTTP errors;
- accepts the ID and falls back to the name (`deleteXByIdOrName(id, name)`).

If the object type has no helper yet, add one to the matching `src/api/` class following these
rules (and add its endpoint to `ApiPath`).

### Rules

- **Never** put cleanup in a `try/finally` inside the test body.
- Prefer API cleanup in hooks over UI steps: it's faster and doesn't depend on the page state
  the failing test left behind.
- Use `afterEach` for objects owned by one test. In **serial** suites where later tests reuse an
  object created by an earlier one, use `afterAll` (module-level IDs) instead.
- In `afterAll`, don't rely on `page` (a hook gets its own page, not the one the test used) —
  construct the API client with only `request` (`new ApiItems(request)`); it then uses `API_TOKEN`
  when set, otherwise the session the setup project saved (the project's `storageState`).
- If the test may still be logged in as another user when it fails (e.g. it switched to an
  invited user), build the API clients in the hook with only `request` so they use the main test
  user's session or the API token instead of the page cookies.
- Reset the teardown state at the end of the hook, so the next test in the file starts clean.
- Account-wide settings a test changes (policies, integrations, preferences…) must be restored in
  the hook too.
- **Set account-wide settings to a known state at the start (tear-up)** when the test depends on
  them — never assume what a previous run left. Use the API, since it's a precondition rather than
  what the test verifies; keep the UI toggling steps that are part of the scenario. Example: a test
  that checks a new API key has no expiry date should first turn the "expire keys after N days"
  policy off through the API, because a crashed earlier run may have left it on. Tear-up protects
  against leftovers from crashed runs, not against another pipeline changing the same setting on
  the same account at the same time.
- **Tear-up** (deleting leftovers from previous runs *before* creating) is still fine inside the
  test — it's a precondition, not teardown.
- **Never work around duplicates** left by other runs (`.first()`, extra filters). If a test fails
  because data is duplicated, fix the teardown of the test that left it.

---

## Playwright Patterns to Follow

**Playwright auto-waits** — don't add redundant waits before interactions:
```typescript
// BAD — toBeVisible() before click() is redundant
await expect(button).toBeVisible();
await button.click();

// GOOD — click() already waits for the element to be actionable
await button.click();
```

**Wait for `data-loading="false"` before interacting with data-dependent elements** — some UI
components have a `data-loading` attribute that is `"true"` while backend data is still being
fetched. The element re-renders once loading completes, flipping the attribute to `"false"`.
Interacting while `data-loading="true"` causes flaky tests because the UI may re-render and
discard the interaction (click, fill, expand, etc.). Whenever an element exposes this attribute,
always wait for it before interacting:

```typescript
// GOOD — waits until data is loaded, then interacts
await waitForLoaded(this.btnExpand);    // = expect(...).toHaveAttribute('data-loading', 'false')
await this.btnExpand.click();

// BAD — clicks immediately; if data-loading="true", the click may be lost on re-render
await this.btnExpand.click();
```

This pattern is especially common on expand/collapse buttons, dropdowns, and any control that
depends on data fetched from the API. Check the element's attributes in the frontend source or
DevTools — if `data-loading` is present, always guard with the wait.

**Wait for the request a UI action triggers, not just the UI** — when a toast or a list update
depends on a backend call, wait for that call (URL from `ApiPath` + method), assert its status
with the body in the message, then check the UI. A UI wait shorter than the request behind it is
a classic source of flakiness, and a failed request should fail with its real status, not as a
timeout.

**Timeouts** — no hardcoded durations in POMs: use `EXPECT_TIMEOUT` from `constants.ts` when a wait
needs an explicit timeout. A single wait for a backend response is capped at **60 s**: an API that
takes longer is a real problem to report, not a timeout to raise — no retries, no longer waits to
dodge it. A test that legitimately needs more total time uses `test.setTimeout(N)` with a comment
saying why. Never use `waitForTimeout` except as a documented last resort.

**Retry flaky OTP / async UI** — use `expect(...).toPass()` for retrying sequences where timing is
uncertain (e.g. an OTP code that can expire mid-step):
```typescript
await expect(async () => {
  await this.inputOtp.fill(genOtpCodeFromB32Seed(seed));
  await this.btnVerify.click();
  await expect(this.msgOtpError).toBeHidden({ timeout: 2_000 });
}).toPass({ timeout: EXPECT_TIMEOUT });
```

**Polling log / console content** — for elements that stream log text (consoles, job output),
use `textContent()` + `indexOf(text, offset)` (character positions), NOT `innerText()` + line
splitting. `innerText()` depends on CSS layout (flex rendering, word-wrap, prefixes) and varies by
browser and viewport, so line-index tracking breaks; `textContent()` returns the raw concatenated
text, so matches are deterministic and long strings never wrap:
```typescript
async stepValidateLogSequence(expected: string[]) {
  let offset = 0;
  for (const text of expected) {
    await expect(async () => {
      const content = (await this.logOutput.textContent()) ?? '';
      const pos = content.indexOf(text, offset);
      expect(pos, `"${text}" not found in the log after position ${offset}`).toBeGreaterThanOrEqual(0);
      offset = pos + text.length;
    }).toPass({ timeout: EXPECT_TIMEOUT });
  }
}
```

**Clearing session between users** — when switching accounts in a serial test:
```typescript
await page.context().clearCookies();
await pomLoginPage.goto();
```

**Clipboard access** (e.g. copying a 2FA seed or a generated key):
```typescript
test.beforeEach(async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read']);
});
```

**`waitForURL` with regex for query params** — when the URL may have additional query
parameters in any order, use a regex instead of a glob:

```typescript
// BAD — only matches if length= is the sole/first param
await this.page.waitForURL(`**/?length=${amount}`);

// GOOD — matches length= anywhere in the query string
await this.page.waitForURL(new RegExp(`[?&]length=${amount}`));
```

**Dynamic URL segments in assertions** — when the expected URL contains a variable part
(e.g. a resource ID), build it from `PagePath`:

```typescript
// Static page
await expect(this.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.ITEMS)));

// Dynamic segment (item detail after creation)
await expect(this.page).toHaveURL(
    new RegExp('^' + escapeRegex(BASE_URL + PagePath.ITEM.replace(':itemId', itemId)))
);
```

**`not.toBeAttached()` for deletion checks** — verifies the element is completely absent
from the DOM, which is stronger than `not.toBeVisible()` (hidden elements still attach):

```typescript
// Verify a table row was deleted
await expect(this.page.getByTestId(`row-${itemId}`)).not.toBeAttached();
```

**Table row scoping** — scope locators to a specific row (e.g. `data-testid="row-{id}"` or
`filter({ hasText })`), then chain within it to avoid ambiguity across rows:

```typescript
const nameCell = this.page.getByTestId(`row-${itemId}`).getByTestId('cell-item-name');
await expect(nameCell).toContainText(itemName);
```

**Private `#method()` for internal locator helpers** — use JS private class fields when a
locator helper is only needed internally and should not be part of the public POM API:
```typescript
class ItemsPage {
  #getRowActionsLocator(itemId: string): Locator {
    return this.page.getByTestId(`item-actions-dropdown-${itemId}`);
  }

  async stepDeleteItem(itemId: string) {
    await test.step(`Delete item ${itemId}`, async () => {
      const actions = this.#getRowActionsLocator(itemId);
      await actions.click();
      await actions.getByRole('menuitem', { name: 'Delete' }).click();
    });
  }
}
```

**Custom dropdown selection** — for non-native `<select>` dropdowns, click to open then select an
option by role:
```typescript
// Open the dropdown, then pick an option by its visible label
await this.dropdownType.click();
await this.dropdownType.getByRole('option', { name: 'Standard' }).click();

// When the option has a nested <span>, scope to it
await this.dropdownTitle.click();
await this.dropdownTitle.getByRole('option', { name: title }).locator('span').click();
```
For a native `<select>`, use `selectOption()` instead.

**Chaining `.locator()` after `getByTestId()`** — use when the test ID is on a wrapper
element and you need to interact with a specific child (e.g. the actual `<input>`):
```typescript
// data-testid is on the wrapper div, but fill/type needs the inner input
this.inputItemName = this.page.getByTestId('item-name-input').locator('input');
// Similarly for label elements wrapping radio buttons/checkboxes:
this.radioTypeStandard = this.page.getByTestId('item-type-standard-radio').locator('label');
```

**Toggles from different component libraries** — a switch's state can live in different attributes
(`aria-checked`, `data-state`, a `checked` input). Write toggle helpers against what the page
actually renders, and prefer role-based checks (`toBeChecked()`) that work across libraries.

---

## Writing Visual Tests

Visual tests live under `src/tests/visual/{feature}/` and capture screenshots at key UI
states. They compare against baseline PNGs stored in `src/snapshots/` (committed to git; path
template `src/snapshots/{testFileDir}/{name}-{projectName}.png`, configured in
`playwright.config.js`). Add one only for stable, layout-critical screens.

### File structure

```
src/tests/visual/items/items-list.visual.spec.ts   ← test file
src/snapshots/visual/items/items-list-chromium.png ← baseline (committed)
```

### The SNAPSHOTS constant (required)

Every visual spec must declare a `SNAPSHOTS` object at the top listing every PNG the file
produces. Use these constants in all `toHaveScreenshot()` calls — **never use string literals
directly**. This is the single source of truth and what `npm run visual:check` scans.

The example uses `page.locator(...)` for masks only to stay short — in real specs, expose the mask
locators from the POM (e.g. `pomItemsPage.tableRows`), like every other locator.

```typescript
// src/tests/visual/items/items-list.visual.spec.ts
import { test, expect } from '../../../fixtures/baseTest';

const SNAPSHOTS = {
    PAGE_AT_REST:   'items-list-at-rest.png',
    MODAL_OPEN:     'items-list-modal-open.png',
    AFTER_CANCEL:   'items-list-after-cancel.png',
} as const;

test('Items list visual regression', {
    tag: ['@fg:items', '@type:visual'],
}, async ({ page, pomItemsPage }) => {

    await pomItemsPage.goto();
    // Wait for the page to be fully loaded before screenshotting
    await pomItemsPage.tableRows.first().waitFor({ state: 'visible' });

    await test.step('Visual: page at rest', async () => {
        await expect(page).toHaveScreenshot(SNAPSHOTS.PAGE_AT_REST, {
            mask: [pomItemsPage.tableRows],  // mask dynamic rows
        });
    });

    await test.step('Visual: modal open', async () => {
        await pomItemsPage.btnAdd.click();
        await expect(pomItemsPage.formAddItem.inputName).toBeVisible();
        await expect(page).toHaveScreenshot(SNAPSHOTS.MODAL_OPEN);
    });

    await test.step('Visual: after cancel', async () => {
        await pomItemsPage.formAddItem.btnCancel.click();
        await expect(pomItemsPage.tableRows.first()).toBeVisible();
        await expect(page).toHaveScreenshot(SNAPSHOTS.AFTER_CANCEL, {
            mask: [pomItemsPage.tableRows],
        });
    });
});
```

### Masking dynamic content

Any content that changes between runs (dates, user-specific data, counts, table rows with live
data) must be masked — otherwise the test will produce false failures:

```typescript
await expect(page).toHaveScreenshot(SNAPSHOTS.PAGE_AT_REST, {
    mask: [
        pomItemsPage.tableRows,        // whole table rows (names, dates)
        pomItemsPage.lastUpdatedDate,  // any date element
    ],
});
```

**What to always mask:** table rows with live data, dates, avatars, counters.
**What doesn't need masking:** page headers, toolbars, empty forms, modal chrome — all static.
The config already freezes CSS animations and allows a 2% pixel difference.

### Baseline workflow

```bash
# 1. First run — generates baselines (test fails; that's expected)
npx playwright test src/tests/visual/my-feature/ --update-snapshots

# 2. Review generated PNGs under src/snapshots/, then commit them
git add src/snapshots/
git commit -m "feat: add visual baselines for my-feature page"

# 3. Subsequent runs — compare against baselines
npx playwright test src/tests/visual/my-feature/

# 4. After an intentional UI change — regenerate and commit
npx playwright test --update-snapshots src/tests/visual/my-feature/
git diff src/snapshots/   # review each changed PNG
git add src/snapshots/ && git commit -m "chore: update visual baselines after <change>"
```

Baselines depend on the OS and fonts: generate them on the same platform CI uses (e.g. the
Playwright Docker image), or CI will report diffs on every run.

### Checking for orphaned PNGs

When a test step is removed, its baseline PNG stays on disk unless manually deleted. Run the
integrity check to catch stale files:

```bash
npm run visual:check
```

This detects:
- **Orphaned PNGs** — on disk but not declared in any `SNAPSHOTS` constant (error)
- **Undeclared calls** — `toHaveScreenshot('literal.png')` instead of `SNAPSHOTS.KEY` (error)
- **Missing baselines** — declared in `SNAPSHOTS` but no PNG yet (warning — expected on first run)
- **Unused keys** — declared in `SNAPSHOTS` but never called (warning)

When removing a test step: remove the `SNAPSHOTS` key, delete the PNG from `src/snapshots/`,
run `npm run visual:check` to confirm clean.

### Adding a CI job for a new feature group

If `.gitlab-ci.yml` has one visual job per feature group and the new tests belong to a group
that has none yet, add one next to the existing visual jobs, copying their shape, e.g.:

```yaml
my-feature-visual:
  stage: test-visual
  extends: .test_visual
  variables:
    FEATURE_GROUP: "my_feature"
```

### Full reference

See `src/docs/visual-testing.md` (when present) for configuration, CI integration and how to
review failures in the HTML report.

---

## Before handing over

1. `npm run lint` and `npm run typecheck`
2. `npm run tests:validation` — required tags present, `@tid` assigned
3. Run the new/changed tests locally (`npx playwright test path/to/file.spec.ts`), ideally twice,
   and check the report shows readable step names and `[cleanup]` steps with no warnings
4. `npm run visual:check` if visual specs or baselines changed

## Key Rules

- **Never import from `@playwright/test` directly in test files** — always use `../../../fixtures/baseTest`
- **All locators live in POM classes** — test files must never define locators. No `page.locator()`, `page.getByRole()`, `page.getByTestId()`, `page.getByPlaceholder()`, or any other `page.getBy*()` call in spec files. If a test needs a locator, add it to the POM class (as a property or helper method) and expose a step method or locator accessor from there. The only `page.*` calls allowed in spec files are `page.goto()` (when not wrapped by a POM), context calls like `page.context().clearCookies()`, and assertions like `expect(page).toHaveURL()`
- **`getByTestId` maps to `data-testid`** (unless `testIdAttribute` is changed in `playwright.config.js`) — check the frontend test-ID reference for the values
- **No hardcoded URLs** — frontend routes go in `PagePath`, backend endpoints (including `waitForResponse` predicates) in `ApiPath`, both in `src/pom/urls.ts`. Add an entry when one is missing
- **`step` methods produce a named step in the HTML report** — use the `@step('Static label')` decorator when the label is fixed; use `test.step(`Dynamic ${value}`, ...)` when the label includes a runtime value
- **Serial describe for stateful flows** — whenever tests 2..N depend on state from test 1
- **One feature per test file** — keep test files focused; don't mix authentication tests with settings tests
- **Tests must be independent when not in serial mode** — each test should be runnable in isolation
- **Unique test data** — prefix created objects with `RUN_PREFIX` (+ a per-spec prefix)
- **Cleanup goes in `test.afterEach`/`test.afterAll` via `runCleanup()`, never in a `try/finally` inside the test** — a timed-out test skips its `finally`. See "Cleaning Up Test Data (Teardown)"
- **Slow backends are real failures** — at most 60 s per backend wait, no retries or longer waits to dodge a slow call; `test.setTimeout(N)` (with a comment) for tests that need more total time; `@slow` / `test.slow()` only for tests longer than 5 minutes
- **No hardcoded timeouts in POMs** — use `EXPECT_TIMEOUT`; no `waitForTimeout` except as a documented last resort
- **No `console.log`** — use `log` / `logWarn` / `logError`
