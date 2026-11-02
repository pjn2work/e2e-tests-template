# GitLab CI/CD Pipeline Guide

How `.gitlab-ci.yml` runs the Playwright E2E suite: stages, variables, test selection, adding a
feature group, reports and the Slack failure analysis.

## Table of Contents
- [Overview](#overview)
- [First-time setup](#first-time-setup)
- [Pipeline stages](#pipeline-stages)
- [Variables](#variables)
- [When jobs run](#when-jobs-run)
- [Test selection](#test-selection)
- [Excluding tests (`EXCLUDE_TESTS`)](#excluding-tests-exclude_tests)
- [Re-run detection](#re-run-detection)
- [Adding a feature group](#adding-a-feature-group)
- [Running the pipeline](#running-the-pipeline)
- [Reports and artifacts](#reports-and-artifacts)
- [Slack failure analysis](#slack-failure-analysis)
- [Troubleshooting](#troubleshooting)
- [Quick reference](#quick-reference)

---

## Overview

- **One dimension: `ENV`** — the environment under test (`QA`, `STG`, `PROD`, i.e. the `Environments`
  enum in `src/pom/constants.ts`). The app URL comes from `BASE_URL_{ENV}` in `.env`.
- **Tag-driven selection** — every job builds a Playwright `--grep` from its feature group (`@fg:`),
  its priority levels (`@level:`) or type (`@release`, `@type:visual`), and the optional
  `EXCLUDE_TESTS` filter.
- **One job per feature group per stage** — `{feature}-ch`, `{feature}-ml`, `{feature}-release`,
  `{feature}-visual`, so a failure points straight at a feature and a priority band.
- **No gating** — every test job starts immediately (`needs: []`) and is `allow_failure: true`; one
  failing feature never blocks another.
- **One merged HTML report** — each job uploads a Playwright blob report; the `report` stage merges
  them into a single `playwright-report/`.
- **Visible exclusions** — whenever tests are excluded (by `EXCLUDE_TESTS` or by re-run detection),
  the job log prints an alert and the list of skipped tests.

---

## First-time setup

1. **Commit `package-lock.json`** — jobs run `npm ci` and the npm cache is keyed on the lockfile.
2. **Keep the Playwright image in sync** — `PLAYWRIGHT_IMAGE` in `.gitlab-ci.yml`
   (`mcr.microsoft.com/playwright:v1.63.0-jammy`) must match `@playwright/test` in `package.json`.
   Bump both together.
3. **Environments** — the `ENV` options in `.gitlab-ci.yml` must match the `Environments` enum in
   `src/pom/constants.ts`, and `.env` must have a `BASE_URL_{ENV}` for each one.
4. **CI/CD variables** — in *Settings → CI/CD → Variables* define the secrets your suite needs
   (see [Secrets](#secrets-settings--cicd--variables)). Mark them **Masked**; mark them **Protected**
   only if pipelines run on protected branches only (schedules on the default branch are fine).
5. **Login** — `SKIP_AUTH` defaults to `true` because the template's demo app has no login. Change
   its default to `"false"` in `.gitlab-ci.yml` once `src/pom/authentication/loginPage.ts` matches
   your app.
6. **Feature groups** — replace the `example` jobs with your own (see
   [Adding a feature group](#adding-a-feature-group)).
7. **Runners (optional)** — GitLab picks any available runner by default. To pin runners, uncomment
   `default: tags:`; to use a different runner per `ENV`, follow the `RUNNER_TAG` example in
   `workflow:rules` and uncomment `tags: [$RUNNER_TAG]` in `.test_base` and `publish-report`.

Look for `TODO(template):` in `.gitlab-ci.yml` for every spot to adapt.

---

## Pipeline stages

```
security            secret_detection                     (every branch except the default one)
test-critical-high  {feature}-ch       + smoke           @level:critical|high
test-medium-low     {feature}-ml                         @level:medium|low
test-release        {feature}-release                    @release
test-visual         {feature}-visual                     @type:visual
report              validate-test-coverage, publish-report, analyze-nightly-failures
```

All test jobs start right away (`needs: []`); stages only group them in the UI. The `report` jobs
wait for every test job and download their artifacts.

| Stage | Jobs | What runs |
|---|---|---|
| `security` | `secret_detection` | GitLab's Secret Detection analyzer. Fails the pipeline if a secret is found. Skipped on the default branch, or when `SECRET_DETECTION_DISABLED=true`. |
| `test-critical-high` | `{feature}-ch` | Tests of the feature tagged `@level:critical` or `@level:high` (visual tests excluded). |
| | `smoke` | Every `@smoke` test, all feature groups — only when `TEST_SCOPE=smoke`. |
| `test-medium-low` | `{feature}-ml` | Tests tagged `@level:medium` or `@level:low` (visual tests excluded). |
| `test-release` | `{feature}-release` | Tests tagged `@release`, regardless of `@level`. |
| `test-visual` | `{feature}-visual` | Tests tagged `@type:visual` (screenshot comparison against `src/snapshots/`). |
| `report` | `validate-test-coverage` | Sums the per-job test counts; **fails if 0 tests ran in the whole pipeline**. |
| | `publish-report` | Merges every job's blob report into one HTML report. |
| | `analyze-nightly-failures` | Optional Slack summary of nightly failures (see [Slack](#slack-failure-analysis)). |

`@release` tests also run in the `-ch` / `-ml` jobs (they have a `@level` too); the `-release` jobs
let you run just the release-readiness subset.

### Job templates

| Template | Sets | Used by |
|---|---|---|
| `.npm_cache` | npm cache (`.npm/`, keyed on `package-lock.json`) | `.test_base`, `publish-report` |
| `.test_base` | image, `npm ci`, artifacts, rules, retry on runner failure, the selection/run script | every test job |
| `.test_critical_high` | `stage: test-critical-high`, `PRIORITY_LEVELS: (critical\|high)` | `{feature}-ch` |
| `.test_medium_low` | `stage: test-medium-low`, `PRIORITY_LEVELS: (medium\|low)` | `{feature}-ml` |
| `.test_release` | `stage: test-release`, `GREP_TYPE_FILTER: @release`, release rules | `{feature}-release` |
| `.test_visual` | `stage: test-visual`, `GREP_TYPE_FILTER: @type:visual` | `{feature}-visual` |

---

## Variables

### Pipeline variables (prefilled in *Run pipeline*)

| Variable | Default | Description |
|---|---|---|
| `ENV` | `QA` | Environment under test: `QA`, `STG`, `PROD`. |
| `EXCLUDE_TESTS` | _(empty)_ | Optional regex; matching tests are excluded. See [Excluding tests](#excluding-tests-exclude_tests). |
| `TEST_SCOPE` | _(empty)_ | _(empty)_: full feature-group suite. `smoke`: only the `smoke` job. `release`: only the `*-release` jobs. |
| `SKIP_AUTH` | `true` | `true`: the app has no login, the setup project saves an empty session. `false`: log in with `USER_EMAIL` / `USER_PASSWORD`. |
| `PLAYWRIGHT_WORKERS` | `3` | Parallel workers per job. |
| `PLAYWRIGHT_RETRIES` | `1` | Retries per failed test. |
| `SLOW_MO` | _(empty)_ | Milliseconds between browser actions. Empty = `playwright.config.js` default (500 on `PROD`, 0 elsewhere). |

Internal (not shown in the form): `PLAYWRIGHT_IMAGE` (Playwright Docker image),
`npm_config_cache` (npm cache folder).

### Secrets (*Settings → CI/CD → Variables*)

`.env.secret` is gitignored and never exists in CI. Every setting it holds locally comes from CI/CD
variables instead — they reach Playwright as environment variables (`process.env`), which is what
`src/pom/constants.ts` reads.

| Variable | Required | Description |
|---|---|---|
| `USER_EMAIL` | when `SKIP_AUTH=false` | Test user email. |
| `USER_PASSWORD` | when `SKIP_AUTH=false` | Test user password. Masked. |
| `API_TOKEN` | no | Bearer token for the API clients in `src/api/` (otherwise they reuse the browser session). |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `EMAIL_FROM` | no | Only if tests read emails through `src/utils/gmail.ts`. |
| `TEST_EMAIL_USER`, `TEST_EMAIL_DOMAIN` | no | Test inbox used by `genEmailAddress()`. |
| `SLACK_WEBHOOK_URL` | no | Slack incoming webhook for `analyze-nightly-failures`. The job is not created when it is unset. |
| `RUN_NIGHTLY_ANALYSIS` | no | Set to `true` on the schedule that should post the nightly Slack summary. |
| `SECRET_DETECTION_DISABLED` | no | `true` skips the `secret_detection` job. |

> **Why the secrets are not declared in `.gitlab-ci.yml`:** a variable declared there with a
> `description` is prefilled in the *Run pipeline* form, and a value submitted from the form
> overrides the project variable — an empty `USER_PASSWORD` field would silently replace the stored
> password. Keep secrets in the project settings only. To use another user for one manual run,
> add `USER_EMAIL` / `USER_PASSWORD` in the form explicitly.

Any other variable read by the suite (`AUTH_SESSION_COOKIE`, `AUTH_MAX_AGE_MINUTES`, `USE_PROXY`,
`PROXY_SERVER`, `BASE_URL_{ENV}` to point a run at a preview deployment, …) can also be set as a
CI/CD or pipeline variable; it overrides `.env`.

---

## When jobs run

| Pipeline source | Feature jobs (`-ch`, `-ml`, `-visual`) | `-release` jobs | `smoke` | Report jobs |
|---|---|---|---|---|
| `push` (no open MR) | not created | not created | not created | not created |
| `merge_request_event` | manual | not created | not created | manual |
| `web` (Run pipeline) | manual | manual | auto if `TEST_SCOPE=smoke` | manual |
| `schedule` | **auto** | not created | auto if `TEST_SCOPE=smoke` | **auto** |
| `pipeline` / `trigger` (upstream project, trigger token) | **auto** | auto if `TEST_SCOPE=release` | auto if `TEST_SCOPE=smoke` | **auto** |

- `TEST_SCOPE=smoke` or `release` removes every feature job: only `smoke` or the `-release` jobs run.
- With `TEST_SCOPE=release` from an upstream pipeline / trigger, the `-release` jobs are
  `allow_failure: false`, so a failing release test fails the pipeline (and the upstream
  `strategy: depend` trigger). Everywhere else test failures are warnings.
- Push pipelines only run `secret_detection`; a push to a branch with an open MR creates no push
  pipeline (the MR pipeline covers it).

---

## Test selection

### Tags

```typescript
test('My test', {
  tag: [
    '@level:critical',   // required: critical | high | medium | low
    '@fg:my_feature',    // required: feature group -> picks the CI jobs
    '@tid:0042',         // required: unique 4-digit test ID (npm run tests:validation)
    '@fmap:f04t001',     // required: feature-map entry
    '@smoke',            // optional: quick check, runs in the `smoke` job
    '@release',          // optional: release readiness, runs in {feature}-release
    '@slow',             // optional: known to be slow (> 5 min)
    '@type:visual',      // optional: visual regression, runs ONLY in {feature}-visual
    '@cycle:2026.4',     // optional: release cycle when the test was added
  ],
}, async ({ ... }) => { ... });
```

### Grep pattern per job

Playwright matches `--grep` against `"<file> <describe> <title> <tags>"`. Each job builds:

| Job | Pattern |
|---|---|
| `{feature}-ch` | `^(?=.*@fg:{feature}\b)(?=.*@level:(critical\|high))(?!.*@type:visual)` |
| `{feature}-ml` | `^(?=.*@fg:{feature}\b)(?=.*@level:(medium\|low))(?!.*@type:visual)` |
| `{feature}-release` | `^(?=.*@fg:{feature}\b)(?=.*@release)` |
| `{feature}-visual` | `^(?=.*@fg:{feature}\b)(?=.*@type:visual)` |
| `smoke` | `^(?=.*@smoke)` |

…plus `(?!.*(?:{EXCLUDE_TESTS}))` when `EXCLUDE_TESTS` is set. `\b` stops `@fg:auth` from matching
`@fg:auth_sso`.

A job that selects 0 tests prints a warning (with the configuration and pattern) and passes;
`validate-test-coverage` fails the pipeline only if **every** job selected 0 tests.

### Reproducing a job locally

```bash
# What would authentication-ch run on QA?
ENV=QA npx playwright test --list \
  --grep "^(?=.*@fg:authentication\b)(?=.*@level:(critical|high))(?!.*@type:visual)"

# Every smoke test
ENV=QA npx playwright test --grep "@smoke" --list
```

---

## Excluding tests (`EXCLUDE_TESTS`)

`EXCLUDE_TESTS` is a free-text **regex** (default empty). Every test job excludes the tests whose
file / title / tags match it, on top of its own selection.

| Value | Effect |
|---|---|
| _(empty)_ | Nothing excluded. |
| `@slow` | Skip slow tests. |
| `@slow\|@type:visual` | Skip slow and visual tests (use a plain `\|` in the form). |
| `@tid:0042` | Skip one test (e.g. a known failure). |
| `checkout` | Skip every test whose file or title contains "checkout". |

When set, each job log shows:

```
ALERT: EXCLUDE_TESTS='@slow' — tests matching it will be EXCLUDED

Tests being SKIPPED (@slow):
  [chromium] › e2e/example/big-import.spec.ts:12:5 › Import 10k rows @level:high @fg:example @slow ...
```

followed by the final list of tests that will run. Tag strings contain no regex metacharacters, so a
tag can be used as-is; escape `.`, `(`, `+`… when matching titles literally.

---

## Re-run detection

When you **retry a test job** in the same pipeline, it skips the tests that already passed (or were
skipped) in any previous attempt of that job: run 1 (3 pass) + run 2 (2 more pass) → run 3 runs only
the rest. The job reads the previous attempts' `test-results/junit.xml` artifacts through the GitLab
API with `CI_JOB_TOKEN`, and prints:

```
ALERT: This is a re-run within pipeline 123456.
       The following 5 test(s) already PASSED in 2 previous attempt(s) and will be EXCLUDED:
  - Add, complete and clear todos
  ...
```

If every selected test already passed, the full selection runs again. A brand-new pipeline always
runs everything. Note: `publish-report` only sees the latest attempt of each job, so after a re-run
the merged report shows the re-run tests, not the ones that passed in earlier attempts (those stay in
the earlier attempt's own `playwright-report/`).

---

## Adding a feature group

1. **Tag the tests** with the new feature group, e.g. `@fg:billing` (plus the other required tags).
2. **Add one block to the `FEATURE GROUPS` section** of `.gitlab-ci.yml` — it is the only place to edit:

   ```yaml
   billing-ch:              { extends: .test_critical_high, variables: { FEATURE_GROUP: "billing" } }
   billing-ml:              { extends: .test_medium_low,    variables: { FEATURE_GROUP: "billing" } }
   billing-release:         { extends: .test_release,       variables: { FEATURE_GROUP: "billing" } }
   billing-visual:          { extends: .test_visual,        variables: { FEATURE_GROUP: "billing" } }
   ```

   `FEATURE_GROUP` must equal the text after `@fg:`. Drop the `-release` / `-visual` line if the
   feature has no `@release` / `@type:visual` tests and you don't want an empty job.
3. **Commit and push.** The jobs appear in the next MR / manual / scheduled pipeline.

To remove a feature group, delete its block. To change a priority band (e.g. move `high` to the
second stage), edit `PRIORITY_LEVELS` in `.test_critical_high` / `.test_medium_low`.

---

## Running the pipeline

### Manually (*CI/CD → Pipelines → Run pipeline*)

1. Pick the branch.
2. Set `ENV` and, if needed, `EXCLUDE_TESTS`, `TEST_SCOPE`, `SKIP_AUTH`, workers / retries.
3. Run, then press ▶ on the jobs you want (feature jobs are manual), and finally on
   `publish-report` / `validate-test-coverage` to get the merged report.

### Scheduled (nightly)

*CI/CD → Schedules → New schedule*, e.g. cron `0 2 * * *`, target branch = default branch, variable
`ENV=QA`. On a schedule every feature job (`-ch`, `-ml`, `-visual`) and the report jobs run
automatically. Create one schedule per environment (e.g. `QA` at 02:00, `STG` at 03:00).

### From another project (e.g. the app's deploy pipeline)

```yaml
e2e-smoke:
  stage: test
  trigger:
    project: my-group/e2e-tests        # TODO: this repo's path
    branch: main
    strategy: depend                   # upstream job reflects the E2E result
  variables:
    ENV: QA
    TEST_SCOPE: smoke                  # or "release", or "" for the full suite
    # BASE_URL_QA: https://preview-123.example.com   # optional: test a preview deployment
```

---

## Reports and artifacts

Each test job keeps (30 days):

```
playwright-report/   HTML report of this job
blob-report/         blob report, renamed {job}-report-*.zip (input of publish-report)
test-results/        traces, screenshots, videos of failed tests + junit.xml
ci-stats/{job}.txt   number of tests selected (input of validate-test-coverage)
playwright/          saved session of the setup project
```

- **JUnit** — `test-results/junit.xml` is uploaded as a JUnit report: results appear in the
  pipeline's *Tests* tab and in MR widgets.
- **Merged HTML report** — `publish-report` merges every `blob-report/*.zip` into one
  `playwright-report/`. Open it from the job page: *Job artifacts → Browse →
  playwright-report/index.html*. On projects with GitLab Pages enabled, GitLab serves it directly
  in the browser at
  `https://<namespace>.gitlab.io/-/<project>/-/jobs/<job-id>/artifacts/playwright-report/index.html`
  (traces open in the built-in trace viewer).
- **Traces locally** — download the artifacts and run
  `npx playwright show-trace test-results/<test>/trace.zip`.

---

## Slack failure analysis

`analyze-nightly-failures` (report stage) runs `src/scripts/pipeline_analysis/analyze_failures.py`:
it finds the latest scheduled `QA` and `STG` pipelines, downloads the merged report of each one's
`publish-report` job and posts to Slack which tests fail in both environments, only in QA, or only in
STG (with failing step and error).

It is **created only when all of these hold**, otherwise it is skipped silently:

- the pipeline is a **schedule**,
- `RUN_NIGHTLY_ANALYSIS=true` — set it only on the **last** nightly schedule (e.g. the `STG` one), so
  both environments have finished,
- `SLACK_WEBHOOK_URL` is defined (*Settings → CI/CD → Variables*, masked). The webhook decides the
  channel.

It authenticates to the GitLab API with `CI_JOB_TOKEN` (no personal token needed) and is
`allow_failure: true`. Optional variables: `PIPELINE_REF` (only consider pipelines of this ref),
`ARTIFACT_JOB_NAME` (job holding the merged report, default `publish-report`). The environment of
each pipeline is read from its `ENV` variable, or from the `ENV:` line the test jobs print in their log.

Run it locally (needs `GITLAB_API_TOKEN` with `read_api`, `GITLAB_PROJECT` = this project's path or
ID, and `GITLAB_API_URL` on self-managed GitLab); see
`src/scripts/pipeline_analysis/README.md`:

```bash
pip install -r src/scripts/pipeline_analysis/requirements.txt
cd src/scripts
python -m pipeline_analysis.analyze_failures --dry-run          # nightly QA vs STG
python -m pipeline_analysis.analyze_trends --week -env QA --dry-run   # weekly trends
```

---

## Troubleshooting

**No test jobs in the pipeline** — push pipelines only run `secret_detection`; run the pipeline
manually or open an MR. `TEST_SCOPE=smoke` / `release` also hides the feature jobs.

**A job reports "0 tests were selected"** — check that the tests carry `@fg:<FEATURE_GROUP>` exactly
and a `@level` of that stage (or `@release` / `@type:visual`), and that `EXCLUDE_TESTS` doesn't match
them. Reproduce locally with the pattern printed in the log + `--list`.

**`validate-test-coverage` failed** — every job selected 0 tests: wrong `ENV`, an `EXCLUDE_TESTS`
that matches everything, or no tagged tests yet.

**`publish-report` failed with "No blob reports found"** — no test job ran any test (e.g. you didn't
start any manual job before running the report).

**"SKIP_AUTH=false but USER_EMAIL and/or USER_PASSWORD are empty"** — define them in *Settings →
CI/CD → Variables*. If they are Protected, the branch must be protected too.

**Login fails in the setup project** — check the credentials for that `ENV`, and the
`[SETUP] Authenticate and save the session` trace in `test-results/`.

**Visual tests fail on every run** — baselines must be generated on the same platform as CI
(the Linux Playwright image). Regenerate them inside the image:
`docker run --rm -v "$PWD":/work -w /work mcr.microsoft.com/playwright:v1.63.0-jammy npx playwright test --grep @type:visual --update-snapshots`.

**Job stuck "pending"** — no runner matches the job's tags; see runner setup in
[First-time setup](#first-time-setup).

---

## Quick reference

### Job names

| Stage | Suffix | Example |
|---|---|---|
| `test-critical-high` | `-ch` | `authentication-ch` |
| `test-medium-low` | `-ml` | `authentication-ml` |
| `test-release` | `-release` | `authentication-release` |
| `test-visual` | `-visual` | `authentication-visual` |

### Template feature groups

`example` (TodoMVC demo — delete once you have real tests), `authentication`.

### Related documentation

- `CLAUDE.md` — project setup, commands and conventions
- `src/scripts/pipeline_analysis/README.md` — Slack analysis scripts
- GitLab CI/CD docs — https://docs.gitlab.com/ee/ci/
