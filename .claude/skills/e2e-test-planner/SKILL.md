---
name: e2e-test-planner
description: >
  Designs a frontend E2E test strategy / test plan and concrete test cases for this Playwright repo
  (created from the e2e-tests template), mapped to the repo's tag conventions (@level, @fg, @fmap,
  @smoke, @release, @slow, @type:visual). Use when the user asks for a test plan, test strategy,
  test cases, test scenarios, "what should we test", "how should we test X", "design tests for",
  coverage gaps for a feature, or gives a Jira ticket / issue / feature description / Confluence
  spec and wants test cases out of it. Also use to analyse or "grill" a product requirements page
  and/or a technical design page for gaps before testing. Designs test cases only; it does not
  write spec code unless the user asks for that afterwards.
---

# E2E Test Planner

Turn a feature, ticket, or spec into a prioritised and tagged set of E2E test cases that fit this
repo. The output is a plan that a tester can review and implement straight away.

## Step 0 — Read the project specifics

Read the `## Project Specifics` section of the root `CLAUDE.md` first. This skill never hardcodes
project facts; it takes them from these fields:

| Field | Used for |
|---|---|
| **App name / short description** | What the product does and who uses it — frames risks and levels |
| **Environments** | Environment constraints in the plan (`ENV` values; URLs live in `.env`) |
| **Feature groups** (`@fg` values and their spec folders) | Choosing `@fg` and the suggested spec location |
| **Feature map (`@fmap`) source of truth** | Step 3 |
| **Frontend test-ID reference** | Testability check in Step 1b |
| **Issue tracker** | Reading tickets in Step 1 (Jira site and project key) |
| **Domain glossary** | Using the product's terms in test case titles and questions |

If a field you need still says `TODO`, ask the user for it (and suggest filling it in `CLAUDE.md`)
instead of guessing. Also skim the rest of `CLAUDE.md` for the repo's rules.

## Step 1 — Gather the input

The input can be any of these:
- **Ticket key or URL** (e.g. `PROJ-1234`): when the **Issue tracker** is Jira, call
  `mcp__atlassian__getJiraIssue` (cloudId = the Jira site host from the issue tracker URL, e.g.
  `acme.atlassian.net`). Read the description, acceptance criteria, linked issues and, when they
  matter, comments. For an epic, also find its children with
  `mcp__atlassian__searchJiraIssuesUsingJql` and `parent = KEY`. For another tracker, use the tools
  available for it or ask the user to paste the ticket.
- **Confluence URL**: call `mcp__atlassian__getConfluenceContent` with the page URL (or the page ID
  from it; cloudId = the site host in the URL). Usually this is one or both of:
  - the **product requirements page** (PM): the *what* and *why*, user stories, acceptance criteria
  - the **technical design page** (developers): the *how*, components, APIs, states, flags, limits
- **Free-text description** or a **feature area** (e.g. "scheduled exports"): use it as given.

If the user gives only one of the two Confluence pages, ask whether the other exists (the ticket
often links it). Do not block on it.

## Step 1b — Grill the requirements

Do this when the input includes a requirements or technical design page. For a small ticket that
is already clear, skip it and ask at most 2 short questions instead.

The aim is to find problems in the documents **before** test cases get built on them. Read both
pages and look for:
- **Gaps**: behaviour the product page needs but the technical page doesn't describe, or the reverse
  (the technical page adds limits, states, errors, or feature flags the product page never mentions)
- **Contradictions** between the two pages, or between the pages and the ticket's acceptance criteria
- **Untestable criteria**: vague wording ("fast", "intuitive", "handles errors gracefully") with no
  observable outcome
- **Unstated rules**: roles and permissions, plans or tiers, environments, limits, empty, loading and
  error states, what happens to existing data, audit trail entries, notifications and emails
- **Lifecycle holes**: states or transitions with no defined outcome
- **Testability**: elements without a `data-testid` (check the **Frontend test-ID reference** from
  Project Specifics, when there is one), data-dependent controls without a `data-loading` attribute
  to wait on, no API to set up or clean up data, dependence on long background jobs, third-party
  services or emails

Then question the user in rounds:
- Each round asks at most ~5 questions, the most blocking first. Leave a question for a later
  round if it depends on another question that's still open.
- Number each question and give your recommended answer. Word it so "yes" accepts the recommendation.
- Look facts up yourself (code, existing tests, tickets, linked pages). Only ask the user for
  decisions and knowledge that isn't written down anywhere.

```
❓ **Q1** - **<title>**: <what's unclear, quoting both pages where they disagree>
📄 Source: product §X / tech §Y
➡️ <recommended answer>
```

Stop when the user confirms you have a shared understanding. Every question the user can't answer
goes into the plan's **Open questions** section, addressed to PM or Dev, and any test case that
depends on one of those questions is marked **blocked**.

## Step 2 — Understand current coverage

Before designing anything, look at what already exists so the plan adds value instead of
duplicating work:
1. Find related specs: grep `src/tests/e2e/` (and `src/tests/visual/`) for the feature's keywords
   and its `@fg:` tag. Read the titles and steps of related tests.
2. Find related POMs in `src/pom/`: list the classes and `step*` methods that can be reused, and
   note which pages or components have no POM yet.
3. Check `src/api/` for API clients that could do setup or teardown (e.g. create a record through
   the API instead of the UI), and which cleanup helpers exist.

## Step 3 — Fetch the feature map

The source of truth for `@fmap` IDs is the **Feature map** field in Project Specifics. Always
fetch it fresh. Don't use cached values:
- **Confluence page**: `mcp__atlassian__getConfluenceContent` with the page URL or ID from Project
  Specifics. Find the rows that match the feature and use their IDs (e.g. `f04t001`) for `@fmap`
  tags.
- **Another source** (spreadsheet, markdown file in the repo): read it the same way, fresh.
- **"none"**: ask the user how `@fmap` should be filled for this project (the tag is required).

If no row fits a test case, say so explicitly — and suggest the row to add. Don't invent IDs. Use
the row's business impact (when the map has one) as an input when you choose `@level`.

## Step 4 — Design the test cases

**Keep it E2E-sized.** Read this before applying any technique:
- Aim for roughly 3–8 test cases per feature, with 1–2 marked `@smoke`. If you go beyond that,
  say why.
- Prefer a few meaningful journeys over many tiny UI checks.
- Push exhaustive input permutations down to API/backend or unit tests and flag them as "better
  covered at API level". For a decision table, cover only the combinations that change what the UI
  shows and leave the rest to the lower levels.
- Merge cases that share the same setup when doing so keeps them independent and readable.

Apply these techniques and keep only the ones that actually produce useful cases:

| Technique | Apply when |
|---|---|
| **Happy path / user journey** | Always. This is the main flow the feature exists for |
| **Equivalence partitioning** | Inputs with classes of valid and invalid values (URLs, names, emails, file types) |
| **Boundary value analysis** | Length limits, numeric ranges, dates, pagination edges, empty vs one vs many |
| **Decision table** | Behaviour depends on combinations (role × plan × object type × setting on/off) |
| **State transition** | Entities with lifecycles (e.g. order: draft → submitted → approved/rejected/cancelled; background job: queued → running → completed/failed; 2FA on/off) |
| **Error guessing / negative** | API errors, validation messages, duplicate entries, unauthorised access, expired session, network failure |
| **Permissions / roles** | Any feature that is visible or editable differently per role or team |
| **Cross-cutting** | Toasts, persistence after reload, navigation and deep links, filters and sorting, audit trail entries created |

Frontend-specific checks to consider: what the UI shows vs what the backend stored (verify through
the API when it's cheap), empty states, loading states, form validation messages, a disabled
control vs a hidden one, and URL/route correctness (`PagePath`). Add a visual regression
(`@type:visual`) only for stable, layout-critical screens.

**Expected results come from an independent source of truth.** That means acceptance criteria,
the requirements page, the technical page, or answers from Step 1b. Never derive them from what the
UI currently does, or the test will lock in existing bugs. If no source defines the expected
outcome, don't guess: add it to **Open questions**.

**Each test case gets a one-line "catches / misses" note:** what regression it would detect and
what it doesn't cover. This makes gaps visible to reviewers.

## Step 5 — Prioritise and tag

For each test case, assign:
- `@level:` follows the repo convention, `critical` > `high` > `medium` > `low`. Required on every
  test, `@release` tests included. Only visual tests never get one (`npm run tests:validation`
  exempts only `@type:visual`):
  - **critical**: a core business or security flow; broken means the product is unusable (e.g.
    login, the main create/submit flow the product exists for, payments)
  - **high**: main feature behaviour or a frequent user path
  - **medium**: secondary options, validation, less common paths
  - **low**: cosmetic, rare edge cases
- `@fg:` reuses an existing feature group when one fits — see **Feature groups** in Project
  Specifics, and check what's in use with `grep -rhoE "@fg:[a-z_]+" src/tests | sort -u`. Propose a
  new one only when nothing fits, and say so (it needs a spec folder, a Project Specifics entry
  and, if CI jobs are keyed by feature group, new jobs in `.gitlab-ci.yml`).
- `@fmap:` from Step 3.
- `@smoke`: fast and catches breakage early. Only a handful per feature.
- `@release`: release-readiness checks.
- `@slow`: only for tests expected to take **more than 5 minutes** (long background jobs, real
  processing). Tests that just need more than the default budget get `test.setTimeout(N)` instead.
- `@type:visual`: visual regression cases. They use `@fg` + `@type:visual` and no `@level`. They
  run in their own CI jobs.
- `@cycle:{year}.{number}`: optional, the release cycle the test is added in (e.g. `@cycle:2026.4`).
- Leave `@tid` out. `npm run tests:validation` assigns it.

## Step 6 — Output

Match the plan's size to the input:
- **Lightweight**: a single ticket that's already clear, with about 4 or fewer cases. Output only
  **Scope** (one line each), the **Test cases** table with a short block per case (steps,
  expected results, catches/misses), and **Open questions** if there are any.
- **Full**: features, epics, or specs that went through Step 1b. Use the full structure below,
  and drop any section that would only hold filler.

Full structure:

```markdown
# Test Plan: {Feature}

**Source:** {ticket key / link / description}  **Feature group:** @fg:{x}  **Feature map:** {fmap IDs}

## Scope
- In scope: ...
- Out of scope / covered elsewhere: ... (e.g. API-level validation → API/backend tests)
- Assumptions: ...

## Risks
| Risk | Impact | Covered by |
|---|---|---|

## Existing coverage
- `path/to/spec.ts`: what it already covers
- Gaps: ...

## Test cases
| # | Title | Technique | Level | Tags |
|---|---|---|---|---|
| TC1 | ... | Happy path | critical | @smoke @fmap:f04t001 |
| TC5 | ... | Visual | — | @type:visual |

### TC1 — {Title}
**Preconditions / setup:** (UI, or an `api*` fixture from `src/api/`)
**Steps:**
1. ...
**Expected results:** (each one cites its source, e.g. AC2, product §3, tech §API errors)
- ...
**Catches / misses:** catches X; doesn't cover Y (covered by TC4 / API tests / not covered)

## Open questions
| # | Question | For | Source | Blocks |
|---|---|---|---|---|
| OQ1 | ... | PM / Dev | product §X vs tech §Y | TC3 |

## Test data & environment
- Data needed, created via API where possible; cleanup approach (`registerCleanup` / `afterEach` + `runCleanup`)
- Environment constraints (which `ENV` values the cases can run on, e.g. no destructive data on PROD)

## Implementation notes
- POM reuse per case: existing `step*` methods (e.g. `ItemsPage.stepXxx`) and new steps or
  locators needed in `src/pom/...` (locators belong in POMs, never in specs)
- Fixtures to add to `pomFixtures.ts` / `apiFixtures.ts`, API clients or cleanup helpers to add in `src/api/`
- Routes / endpoints to add to `PagePath` / `ApiPath`
- Suggested spec file location: the feature group's folder, `src/tests/e2e/{feature}/{name}.spec.ts`
  (visual: `src/tests/visual/{feature}/{name}.visual.spec.ts`)
- Serial vs independent tests
```

Keep each test case concise: steps describe user actions, and expected results are observable
outcomes. Use the **Domain glossary** terms. Order the test cases by level, highest first, with
visual cases last.

After presenting the plan, offer to (a) save it as a markdown file, (b) publish it as a shareable
page, or (c) start implementing the selected test cases with the `e2e-test-writer` skill.
