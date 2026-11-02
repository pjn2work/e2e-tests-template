# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Specifics

> TODO(template): fill in every field when creating a project from this template. The skills in
> `.claude/skills/` read this section instead of hardcoding project facts — while a field still says TODO,
> they will ask you for it.

- **App name / short description**: TODO(template) — e.g. "Acme Portal, the customer-facing web app"
- **Environments**: QA, STG, PROD (`ENV` values; URLs live in `.env` as `BASE_URL_{ENV}` / `API_URL_{ENV}`)
- **GitLab project path**: TODO(template) — e.g. `my-group/e2e-tests-acme`
- **GitLab Pages report URL pattern**: TODO(template) — e.g. `https://my-group.gitlab.io/e2e-tests-acme/{pipeline_id}/`
- **Feature groups** (`@fg` value → spec folder):
  - `authentication` → `src/tests/e2e/authentication/`
  - `example` → `src/tests/e2e/example/` (template demo — delete when the first real feature exists)
- **Feature map (`@fmap`) source of truth**: TODO(template) — Confluence page URL + ID, or "none"
- **Frontend test-ID reference**: TODO(template) — URL of the frontend file listing `data-testid` values, or "none"
- **Issue tracker**: TODO(template) — e.g. Jira project `PROJ`, `https://acme.atlassian.net/browse/PROJ`
- **Domain glossary**: TODO(template) — product terms tests and test names use (e.g. "Workspace: …")

## Project Overview

Playwright E2E test framework (TypeScript, Page Object Model, custom fixtures, environment-based configuration)
for the app described above. Created from the e2e-tests template.

## Essential Commands

```bash
# Setup
npm install
npx playwright install
cp .env.example .env.secret   # then fill it in

# Run
npm test                                            # all tests (ENV from .env.secret)
ENV=STG npm test                                    # another environment
npx playwright test src/tests/e2e/example/todo.spec.ts:18 --debug
npx playwright test --grep "@level:(critical|high)"
npx playwright test --grep "@fg:authentication"
npx playwright test --trace on
npm run test:unit                                   # framework helper unit tests

# Reports & debugging
npx playwright show-report
npx playwright show-trace path/to/trace.zip

# Tooling
npm run codegen              # recorder, already logged in
npm run lint
npm run typecheck
npm run tests:validation     # check required tags, auto-assign @tid
npm run visual:check         # orphaned / missing visual baselines
npm run tests:confluence:dryrun   # @fmap → Confluence sync (see src/docs/fmap-confluence-sync.md)
npm run clean:auth           # delete saved sessions (forces a new login)
```

## Architecture

### Page Object Model (POM)
Every page / component is a TypeScript class in `src/pom/{feature}/`:
- **Locators**: readonly properties created in the constructor.
- **Step methods**: prefixed with `step` (e.g. `stepLoginUsingCredentials`). Use the `@step('...')` decorator from
  `src/pom/common.ts` for static labels, or `test.step(\`... ${value}\`, ...)` for labels with runtime values.
- **Navigation**: a `goto()` method that navigates and verifies the URL.
- Constructor signature: `(page: Page, testInfo?: TestInfo)` — `testInfo` enables the `@step` decorator.

Canonical example: `src/pom/example/todoPage.ts` + `src/tests/e2e/example/todo.spec.ts`.

### Custom fixtures (`src/fixtures/`)
- `envFixtures.ts`: `envEnvironment`, `envEmail`, `envPassword`
- `pomFixtures.ts`: one `pom*` fixture per POM class (`pomLoginPage`, `pomTodoPage`, …) — register every new POM here
- `apiFixtures.ts`: one `api*` fixture per API client (`apiItems`, …)
- `baseTest.ts`: composes them all; attaches the page HTML to the report when a test fails

Always import from the fixtures, never from `@playwright/test`:
```typescript
import { test, expect } from '../../../fixtures/baseTest';
```

### API clients (`src/api/`)
Extend `ApiClient` (`src/api/apiClient.ts`): it resolves the API base URL, auth (`API_TOKEN` bearer, or the browser
session cookies via `page.request`) and a 30 s timeout. Use API clients for test data setup and teardown, never to
replace the UI flow under test. `src/api/apiItems.ts` is an example to replace.

### Authentication: "login once"
1. The `setup` project (`src/tests/auth.setup.ts`) runs once per machine, logs in through `LoginPage` and saves the
   session to `playwright/.auth/user_{ENV}.json`.
2. The `chromium` project reuses that session for every test.
3. The session is reused while valid: `AUTH_SESSION_COOKIE` expiry (30-min buffer) or, if unset, file age
   < `AUTH_MAX_AGE_MINUTES`.
4. `SKIP_AUTH=true` saves an empty session (apps without login — the template's demo app).
Tests that must start logged out use `test.use({ storageState: { cookies: [], origins: [] } })`.

### Environment configuration
- **`.env`** — static, non-sensitive config (`BASE_URL_{ENV}`, `API_URL_{ENV}`, `AUTH_SESSION_COOKIE`). Committed.
- **`.env.secret`** — per-run config and secrets (`ENV`, `USER_EMAIL`, `USER_PASSWORD`, `SKIP_AUTH`, `API_TOKEN`,
  `USE_PROXY`/`PROXY_SERVER`, `GMAIL_*`, `CONFLUENCE_*`). Gitignored; template in `.env.example`.
Both are loaded by `src/pom/constants.ts`; `.env.secret` wins (`override: true`). Environments are the
`Environments` enum in `constants.ts` — each needs a `BASE_URL_{ENV}`.

### Constants & URLs
- `src/pom/constants.ts` — environment helpers, `EXPECT_TIMEOUT` / `TEST_TIMEOUT`, `AssetFile`, enums
- `src/pom/urls.ts` — `BASE_URL`, `API_URL`, `PagePath` (frontend routes), `ApiPath` (backend endpoints)

```typescript
await expect(page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL + PagePath.HOME)));
```

## Test Structure

```typescript
import { test } from '../../../fixtures/baseTest';

/*
 * Test plan — features exercised
 * ─────────────────────────────
 *  Example
 *    • Add todos
 */

test('Add, complete and clear todos', {
  tag: ['@level:critical', '@smoke', '@fg:example', '@fmap:f01t001', '@tid:0001'],
  annotation: [{ type: 'issue', description: 'https://your-tracker/browse/PROJ-1' }],
}, async ({ pomTodoPage }) => {
  await pomTodoPage.goto();
  await pomTodoPage.stepAddTodo('buy milk');
});
```

### Test tags
- `@level:(critical|high|medium|low)` — priority (`critical` > `high` > `medium` > `low`). **Required**, except on
  visual tests (`@type:visual`), which run in their own CI stage.
- `@fg:{feature}` — feature group (see Project Specifics). **Required.**
- `@tid:{number}` — unique 4-digit test ID. **Required** — auto-assigned by `npm run tests:validation`.
- `@fmap:{id}` — feature map link (e.g. `@fmap:f01t001`). **Required.** Check the feature map page whenever a test is
  created or its scope changes: add missing `@fmap` tags, remove the ones that no longer apply.
- `@smoke` — quick tests that detect problems fast, regardless of level. Optional.
- `@release` — release readiness checks. Optional.
- `@slow` — only for tests that take **more than 5 minutes**. Optional.
- `@type:visual` — visual regression test. Optional.
- `@cycle:{year}.{number}` — release cycle when the test was added (e.g. `@cycle:2026.4`). Optional.

## Rules

- **No locators in spec files.** No `page.locator()` / `page.getBy*()` in specs — add the locator to the POM and expose
  it through a step method or accessor.
- **No hardcoded URLs.** Frontend routes go in `PagePath`, backend endpoints (including `waitForResponse`
  predicates) in `ApiPath`, both in `src/pom/urls.ts`. Add an entry when one is missing.
- **No hardcoded timeouts in POMs** — use `EXPECT_TIMEOUT` from `constants.ts`. A test that needs more time uses
  `test.setTimeout(N)` with a comment saying why; `@slow` / `test.slow()` are only for tests longer than 5 minutes.
- **Slow backends are real failures.** Don't add retries or stretch API waits beyond 60 s to dodge a slow call —
  let the test fail and report it as a backend/environment problem.
- **No `waitForTimeout`** except as a documented last resort.
- **Tests are independent** and don't rely on execution order (except explicit `mode: 'serial'` suites).
- **Unique test data**: prefix the names of created objects with `RUN_PREFIX` (`src/utils/common.ts`).
- Keep `console.log` out of tests and POMs; use `log` / `logWarn` / `logError` from `src/utils/logging.ts` (quiet in
  CI unless `VERBOSE=true`; pass `testInfo` to attach the message to the report). The setup project
  (`src/tests/auth.setup.ts`) and `src/utils/auth.ts` use `console` on purpose, so those lines still appear in CI.

## Important Patterns

### Playwright auto-waiting
Playwright waits for elements to be actionable. `toBeVisible()` / `toBeEnabled()` before `click()` are redundant.

### Waiting for backend data (`data-loading`)
When an element exposes `data-loading`, wait for `"false"` before interacting — it re-renders when the data arrives:
```typescript
await waitForLoaded(this.expandBtn);   // src/pom/common.ts
await this.expandBtn.click();
```

### Waiting for the request a UI action triggers
Register the listener before the action, then assert the status (see `waitForSearchResponse` in `src/pom/common.ts`):
```typescript
const responsePromise = this.page.waitForResponse(r => r.url().includes(ApiPath.ITEMS) && r.request().method() === 'POST');
await this.btnSave.click();
expect((await responsePromise).status()).toBe(201);
```

### Polling log / console content
Use `textContent()` + `indexOf(text, offset)` (character positions), not `innerText()` + line splitting: `innerText()`
depends on CSS layout and wrapping, `textContent()` is deterministic.

### Cleaning up test data (`afterEach` + `runCleanup`)
Objects created by a test are deleted in `test.afterEach` (or `test.afterAll` for objects shared by a serial suite),
**never in a `try/finally` inside the test** — a timed-out test skips its `finally`, after hooks always run. The test
records the object's name (before the create step) and ID (once known); the hook deletes by ID, or by name when no
ID was captured. Wrap each deletion in `runCleanup(label, action)` (`src/utils/cleanup.ts`): errors, `false` results
and hangs become report warnings, never test failures.

`registerCleanup()` (`src/utils/registerCleanup.ts`) registers that hook for you:
```typescript
const createdItem = registerCleanup('item', (item, request) =>
    new ApiItems(request).deleteItemByIdOrName(item.id, item.name));

test('...', async ({ pomItemsPage }) => {
  createdItem.name = itemName;
  createdItem.id = await pomItemsPage.stepCreateItem(itemName);
});
```
Cleanup helpers in API clients treat an absent object as success and return `false` only when deletion failed.

### Test IDs
`page.getByTestId('x')` matches `data-testid="x"` (change `testIdAttribute` in `playwright.config.js` if the frontend
uses another attribute). See the frontend test-ID reference in Project Specifics.

### Emails and 2FA
- New users: `genEmailAddress()` (`src/utils/common.ts`) — plus-addressing on the test inbox (`TEST_EMAIL_*`).
- Emails sent by the app: `getUrlFromEmail(email, { subjectFilter, afterTimestamp })` (`src/utils/gmail.ts`).
- 2FA: `genOtpCodeFromB32Seed()` / `genOtpCodeFromHexSeed()` (`src/utils/common.ts`).

## Project Configuration (`playwright.config.js`)
- Test directory `./src/tests`; timeouts from `constants.ts` (slower environments get double)
- Fully parallel; `PLAYWRIGHT_WORKERS` / `PLAYWRIGHT_RETRIES` override workers (2 local / 3 CI) and retries (1 in CI)
- Reporters: HTML + JUnit + custom console reporter (+ blob in CI, merged in the report stage)
- Projects: `setup` (login once) → `chromium` (E2E + visual); `unit` (framework helpers, no session)
- Visual baselines in `src/snapshots/{testFileDir}/` — see `src/docs/visual-testing.md`

## File Organization

```
src/
├── pom/                 # Page Object Model
│   ├── constants.ts     # environment helpers, timeouts, enums, AssetFile
│   ├── urls.ts          # BASE_URL, API_URL, PagePath, ApiPath
│   ├── common.ts        # @step decorator and shared helpers
│   └── {feature}/       # feature POMs
├── api/                 # API clients (ApiClient base + one class per resource)
├── fixtures/            # baseTest + env / pom / api fixtures
├── tests/
│   ├── auth.setup.ts    # login once
│   ├── e2e/{feature}/   # *.spec.ts
│   ├── visual/{feature}/  # *.visual.spec.ts
│   └── unit/            # framework helper tests
├── utils/               # logging, cleanup, auth, gmail, common, fileCompare, custom reporter
├── scripts/             # validator, codegen, Confluence sync, visual check, pipeline_analysis (Python)
├── assets/{feature}/    # test files (inputs, expected exports with <DONTCARE>) — register in AssetFile, see assets/README.md
├── snapshots/           # visual baselines (committed)
└── docs/                # developer guide, test strategy, CI, visual testing, fmap sync
.claude/skills/          # e2e-test-planner, e2e-test-writer, e2e-pipeline-triage
playwright/.auth/        # saved sessions (gitignored)
```

## Claude skills
- `e2e-test-planner` — test strategy / test cases from a ticket or spec, mapped to the tag conventions.
- `e2e-test-writer` — writes specs, POMs, fixtures and API clients following this file.
- `e2e-pipeline-triage` — triages failed GitLab pipelines from their Playwright reports and traces.
