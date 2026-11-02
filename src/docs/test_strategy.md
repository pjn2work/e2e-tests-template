# E2E Test Strategy

## Overview

This suite validates the application's frontend end to end: a real browser (Chromium) drives deployed environments
(QA, STG, PROD) through an authenticated session, the way a user would. It complements — it does not replace — unit
and integration tests owned by the application teams: E2E tests cover user journeys across the stack, so they are
fewer, slower and more valuable per test.

<!-- TODO(template): one paragraph on what the app is and which journeys matter most to the business. -->

## What belongs in an E2E test

| Test here | Leave to unit / API / component tests |
|---|---|
| Golden paths of each feature, as a user performs them | Every validation rule or input combination |
| Flows crossing several pages or services (sign-up → email → first login) | Pure backend logic (cover it with API tests) |
| Critical error paths a user can hit (wrong password, permission denied) | Rendering details of a single component |
| Integration points that only show in a deployed environment (auth, emails, third parties) | Exhaustive edge cases |
| What looks right (visual regression) on key pages | Pixel details of every state |

Rule of thumb: one E2E test per user-visible behaviour, with the data set up through the API when the setup itself
is not what is being tested.

## Risk tiers and priority levels

Every test carries exactly one `@level`, which decides when it runs in the pipeline:

| Priority | CI stage | Scope | Examples (generic) |
|----------|----------|-------|--------------------|
| **Critical** | `test-critical-high` | Core user flows that must never break | Login, create the main business object, the primary action of the product |
| **High** | `test-critical-high` | Important features with direct user impact | User management, settings, main error paths |
| **Medium** | `test-medium-low` | Secondary features, edge cases | Export/import, filters, negative validations |
| **Low** | `test-medium-low` | Nice-to-have coverage | Minor UI states, cosmetic behaviour |
| **Release** (`@release`) | `test-release` | Release readiness gate | A subset of critical/high tests run before deploying |
| **Visual** (`@type:visual`) | `test-visual` | Visual regression | Screenshot comparisons of key pages |
| **Smoke** (`@smoke`) | `smoke` job | Fast "is it up?" check, e.g. after a deploy | Login + one golden path per feature |

The business impact recorded in the feature map (`@fmap`) and the test's `@level` usually match: a critical feature
gets at least one critical test.

## Coverage goals

- Every feature group has at least one `@level:critical` test on its golden path.
- Every test links to the feature-map entries it covers (`@fmap`); coverage per feature × business impact is
  reported by `npm run tests:confluence:dryrun` (see `fmap-confluence-sync.md`).
- New features get tests before release; a bug that escaped gets a regression test at the level of its impact.
- `@release` tests are the minimum gate for a deployment and must stay green and fast.
- `npm run tests:validation` shows the distribution per feature group and level — watch for features with only
  low-level tests, or levels with no tests.

## Test independence

- Tests are fully parallel by default — no shared state, no order dependency.
- Each test gets a fresh page through the fixtures and creates the data it needs (API for setup, UI for what is
  being tested), named with the run prefix (`RUN_PREFIX`).
- Authentication is cached per environment (login once per machine, every test reuses the session).
- Cleanup runs in `afterEach` / `afterAll` through `runCleanup()` / `registerCleanup()` — never in a `try/finally`
  inside the test, which is skipped on timeout. Cleanup failures are reported as warnings, never as test failures.

### Exception: serial tests

For workflows whose steps depend on expensive shared state (e.g. a resource that takes minutes to provision, then
several checks on it), tests use `test.describe.configure({ mode: 'serial' })` and share a browser page. They
instantiate POMs directly instead of using fixtures, and clean up in `afterAll`. Keep these rare: a failure skips
the rest of the suite.

## Environment strategy

| Environment | Purpose | Runs |
|-------------|---------|------|
| **QA** | Daily validation of the latest builds | Nightly full suite, MR pipelines, manual runs |
| **STG** | Pre-production checks | Nightly full suite, release gate |
| **PROD** | Production monitoring | Smoke / critical subset only — slower (`SLOW_MO`, doubled timeouts), and every created object must be cleaned up |

<!-- TODO(template): adjust to your environments (Environments enum in src/pom/constants.ts). -->

Comparing the nightly results of two environments (`pipeline_analysis/analyze_failures.py`) separates environment
problems (fails in one only) from product or test problems (fails in both).

## Pipeline architecture

The GitLab pipeline (see `gitlab-ci.md`) has these stages:

1. **Security** — secret detection.
2. **Test critical/high** — one job per feature group (`{feature}-ch`).
3. **Test medium/low** — one job per feature group (`{feature}-ml`).
4. **Test release** — release readiness (`{feature}-release`).
5. **Test visual** — visual regression (`{feature}-visual`).
6. **Report** — merged HTML report, zero-tests guard, nightly failure analysis to Slack.

All test stages run independently (no gating), so one red stage does not hide results of the others.
Jobs select tests by grep on `@fg` + `@level` / `@release` / `@type:visual`, which is why the tags are mandatory and
validated.

## Handling failures

1. Open the trace (steps, network, console) before changing anything.
2. Classify: **product bug** (report it, link it as an `issue` annotation), **slow or broken environment**
   (report it — don't raise timeouts), **test bug** (wrong wait, stale locator, leftover data), or **intentional
   product change** (update the POM/test).
3. A flaky test is a test bug: fix the wait condition; quarantine it (`test.fixme` with an issue link) only while
   the fix is in progress.
4. Weekly trend analysis (`analyze_trends.py`) separates persistent failures from flaky ones.

## Maintenance practices

- Locators and flows live in POMs, so a UI change is fixed in one place.
- Ask the frontend team for stable test IDs and `data-loading` attributes on data-driven components.
- Review the tag distribution and the feature-map coverage each release cycle (`@cycle` marks when tests were added).
- Delete tests that no longer map to a feature; never reuse their `@tid`.
