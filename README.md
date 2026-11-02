# E2E Tests Template

A ready-to-use Playwright + TypeScript E2E test framework. Create a project from it and start writing tests:
the tooling, conventions, CI pipeline and Claude Code skills are already set up.

**What's included**
- Page Object Model with a `@step` decorator, custom fixtures (`pom*`, `api*`, `env*`), and an `ApiClient` base for
  test data setup and teardown
- Log in once per run: the session is saved and reused by every test (or `SKIP_AUTH=true` for apps without login)
- `.env` (static, committed) and `.env.secret` (secrets, gitignored) configuration per environment
- Tag conventions (`@level`, `@fg`, `@tid`, `@fmap`, `@smoke`, `@release`…) plus a validator that auto-assigns `@tid`
- Safe cleanup (`runCleanup` / `registerCleanup`): teardown never fails a test, and never gets skipped on timeouts
- Visual regression setup, a recorder that starts already logged in, an ESLint config with the Playwright rules,
  and unit tests for the framework helpers
- Staged GitLab CI (critical/high → medium/low → release → visual → merged report)
- Pipeline failure analysis scripts (Python, optional Slack reporting) and a Confluence `@fmap` sync
- Claude Code skills: **e2e-test-planner**, **e2e-test-writer**, **e2e-pipeline-triage**, plus a `CLAUDE.md` with
  the rules

The template ships a working demo, a TodoMVC POM and spec against `https://demo.playwright.dev/todomvc`, so you can check
the setup before writing your first real test.

---

## 🧰 Creating a project from this template

1. **Create the repo** from this template, or copy it:
   `git clone <template> my-e2e && cd my-e2e && rm -rf .git && git init`.
2. **Install**:
   ```bash
   npm install
   npx playwright install
   cp .env.example .env.secret
   ```
3. **Check that the demo passes**: `npm test`. It runs the TodoMVC example with `SKIP_AUTH=true`.
4. **Point it at your app**:
   - `src/pom/constants.ts` → the `Environments` enum (your environment names) and which ones are "slow".
   - `.env` → `BASE_URL_{ENV}` (and `API_URL_{ENV}`) for each environment, plus `AUTH_SESSION_COOKIE`.
   - `.env.secret` → `ENV`, `USER_EMAIL`, `USER_PASSWORD` and `SKIP_AUTH=false`.
   - `src/pom/authentication/loginPage.ts` → your login form's locators and the post-login check.
   - `playwright.config.js` → `testIdAttribute` if your frontend doesn't use `data-testid`.
   - `src/pom/common.ts` → `closeAlertMessage` for your toast component.
   - `src/api/apiClient.ts` → API auth if it isn't a bearer token or session cookies.
5. **Fill in `## Project Specifics` in `CLAUDE.md`**: app name, GitLab path, feature groups, feature map page,
   test-ID reference, issue tracker and glossary. The Claude skills read it.
6. **CI**: set the CI/CD variables listed in [`src/docs/gitlab-ci.md`](src/docs/gitlab-ci.md) and list your feature
   groups in `.gitlab-ci.yml`.
7. **Project metadata**: update `package.json` (name, description) and `CODEOWNERS`.
8. **Remove the demo** once your first real test exists:
   - delete `src/pom/example/`, `src/tests/e2e/example/`, `src/tests/visual/example/` and `src/assets/example/`,
     plus the `EXAMPLE_*` entries in `AssetFile` (`src/pom/constants.ts`);
   - remove `pomTodoPage` from `src/fixtures/pomFixtures.ts`;
   - remove the `example` feature group from `.gitlab-ci.yml` and from `CLAUDE.md`;
   - replace `src/api/apiItems.ts` with your first real API client.

Run `grep -rn "TODO(template)" --exclude-dir=node_modules .` to find every remaining placeholder.

---

## 🚀 Running tests

```bash
npm test                                        # everything, ENV from .env.secret
ENV=STG npm test                                # another environment
npx playwright test --debug                     # step through with the inspector
npx playwright test src/tests/e2e/example/todo.spec.ts:18 --debug
npx playwright test --grep "@level:(critical|high)"
npx playwright test --grep "(?=.*@fg:authentication)(?=.*@level:critical)"   # combine filters
npx playwright test --grep "@tid:(0001|0003)"
npx playwright test --trace on
npm run test:unit                               # framework helper unit tests

npx playwright show-report                      # HTML report
npx playwright show-trace path/to/trace.zip
```

## 📦 Scripts

| Script | Command | Description |
|--------|---------|-------------|
| Run tests | `npm test` | Run Playwright tests |
| Unit tests | `npm run test:unit` | Framework helper tests only |
| Release tests | `npm run test:release` | Tests tagged `@release` |
| Validate tests | `npm run tests:validation` | Check required tags, auto-assign `@tid`, show distribution |
| Codegen | `npm run codegen` | Playwright recorder, already logged in |
| Lint / types | `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |
| Clean auth | `npm run clean:auth` | Delete saved sessions (forces a new login) |
| Visual check | `npm run visual:check` | Find orphaned or missing visual baselines |
| fmap sync | `npm run tests:confluence[:dryrun]` | Sync `@fmap` → `@tid` to the Confluence feature map |

## ⚙️ Configuration

| File | Committed | Purpose |
|------|-----------|---------|
| `.env` | Yes | Static config: `BASE_URL_{ENV}`, `API_URL_{ENV}`, `AUTH_SESSION_COOKIE` |
| `.env.secret` | No | Per-run config and secrets: `ENV`, `USER_EMAIL`, `USER_PASSWORD`, `SKIP_AUTH`, `API_TOKEN`, proxy, Gmail, Confluence |
| `.env.example` | Yes | Template for `.env.secret` |

`src/pom/constants.ts` loads both files, and `.env.secret` takes precedence.

## 🏷️ Test tags

| Tag | Required | Meaning |
|-----|----------|---------|
| `@level:(critical\|high\|medium\|low)` | ✅ | Priority |
| `@fg:{feature}` | ✅ | Feature group (= spec folder, and the CI job split) |
| `@tid:NNNN` | ✅ | Unique test ID, auto-assigned by `npm run tests:validation` |
| `@fmap:{id}` | ✅ | Feature map entry the test covers |
| `@smoke` | | Fast tests that detect problems early |
| `@release` | | Release readiness checks |
| `@slow` | | Only for tests longer than 5 minutes |
| `@type:visual` | | Visual regression test |
| `@cycle:YYYY.N` | | Release cycle when the test was added |

## 🗂️ Structure

```
src/
├── pom/            # Page Object Model (constants.ts, urls.ts, common.ts, {feature}/)
├── api/            # API clients (ApiClient base)
├── fixtures/       # baseTest + env / pom / api fixtures
├── tests/          # auth.setup.ts, e2e/{feature}/, visual/{feature}/, unit/
├── utils/          # logging, cleanup, auth, gmail, common, fileCompare, custom reporter
├── scripts/        # validator, codegen, global setup, Confluence sync, visual check, pipeline_analysis/
├── assets/         # test files
├── snapshots/      # visual baselines
└── docs/           # guides
.claude/skills/     # Claude Code skills
```

## 🤖 Claude Code

Open the repo with Claude Code. `CLAUDE.md` holds the conventions and the skills load on their own:
- *"Plan tests for PROJ-123"* uses **e2e-test-planner**, which produces test cases mapped to the tags.
- *"Write a test for the checkout flow"* uses **e2e-test-writer**, which writes the POM, fixture and spec.
- *"Why did pipeline 12345 fail?"* uses **e2e-pipeline-triage**. It downloads the reports and traces and sorts each
  failure into one of these causes: real bug, slow backend, flaky test, frontend change, leftover data or environment.

## 📚 Docs

- [Developer guide](src/docs/developer.md)
- [Test strategy](src/docs/test_strategy.md)
- [GitLab CI](src/docs/gitlab-ci.md)
- [Visual testing](src/docs/visual-testing.md)
- [Feature map Confluence sync](src/docs/fmap-confluence-sync.md)
- [Pipeline analysis scripts](src/scripts/pipeline_analysis/README.md)
