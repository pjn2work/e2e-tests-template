# Visual Regression Testing

## Table of Contents
- [Overview](#overview)
- [How It Works](#how-it-works)
- [File Structure](#file-structure)
- [The Example Spec](#the-example-spec)
- [Test Anatomy](#test-anatomy)
- [SNAPSHOTS Constant Convention](#snapshots-constant-convention)
- [Snapshot Integrity Check](#snapshot-integrity-check)
- [Generating Baselines](#generating-baselines)
- [Writing Visual Tests](#writing-visual-tests)
- [Masking Dynamic Content](#masking-dynamic-content)
- [Configuration](#configuration)
- [CI Integration](#ci-integration)
- [Reviewing Failures](#reviewing-failures)
- [Checklist for New Visual Tests](#checklist-for-new-visual-tests)

---

## Overview

Visual regression tests verify that the UI **looks right** by comparing screenshots against committed baseline
images. If a screenshot differs from its baseline beyond an acceptable pixel threshold, the test fails.

They complement functional tests (which verify behaviour) and catch:
- unintended layout shifts or style regressions;
- component changes that break visual consistency;
- CSS changes with side effects on other pages.

They use Playwright's built-in `toHaveScreenshot()` — no external service or paid tool.

---

## How It Works

```
No baseline yet          →  Playwright writes the actual PNG  →  test FAILS ("snapshot doesn't exist")
                                                                        ↓
                                              Generate baselines in the CI Docker image (--update-snapshots)
                                                                        ↓
                                                      Review the PNGs, commit them to git
                                                                        ↓
Next runs                →  screenshot compared to the baseline (≤ 2% of pixels may differ)
                                    ┌───────────────────────────────────┤
                                 PASS ← diff ≤ 2%          diff > 2% → FAIL
                                                                        ↓
                                        HTML report: expected / actual / diff (+ slider)
                                                                        ↓
                                  Intentional change? → regenerate the baseline, commit it
                                  Regression?         → fix the code
```

**Key properties**
- Baselines are PNGs committed to git under `src/snapshots/` — they are the source of truth.
- Rendering depends on the OS, fonts and browser build: **baselines must be generated in the same Linux Playwright
  Docker image CI uses** (see [Generating Baselines](#generating-baselines)). A baseline made on macOS or Windows
  will fail in CI.
- Animations are disabled globally; a 2% pixel difference absorbs anti-aliasing noise.

---

## File Structure

```
src/
├── tests/visual/                         # all visual specs: *.visual.spec.ts
│   └── example/
│       └── todo-empty.visual.spec.ts     # the template's example
└── snapshots/                            # baselines — committed to git
    └── visual/
        └── example/
            └── todo-empty-chromium.png   # generated, not shipped with the template
```

PNG path (set in `playwright.config.js` → `snapshotPathTemplate`):

```
src/snapshots/{testFileDir}/{screenshotName}-{projectName}.png
```

`toHaveScreenshot('todo-empty.png')` in `src/tests/visual/example/todo-empty.visual.spec.ts` (project `chromium`)
→ `src/snapshots/visual/example/todo-empty-chromium.png`.

---

## The Example Spec

`src/tests/visual/example/todo-empty.visual.spec.ts` screenshots the empty TodoMVC demo page:

```typescript
import { test, expect } from '../../../fixtures/baseTest';

const SNAPSHOTS = {
    TODO_EMPTY: 'todo-empty.png',
} as const;

test('Empty todo list screenshot', {
    tag: [
        '@fg:example',
        '@type:visual',
        '@fmap:f01t002',
        '@tid:0004',
    ],
}, async ({ page, pomTodoPage }) => {

    await pomTodoPage.goto();
    await expect(pomTodoPage.listItems).toHaveCount(0);

    await test.step('Visual: empty todo list', async () => {
        await expect(page).toHaveScreenshot(SNAPSHOTS.TODO_EMPTY, {
            mask: [],
        });
    });
});
```

The template ships **without** its baseline PNG, on purpose: it must be generated in your CI image. Until you do,
the example fails with *"A snapshot doesn't exist"* and `npm run visual:check` reports a *missing PNG* warning.
Generate it with the Docker command below, or delete the example along with the other `example` files.

---

## Test Anatomy

### Tags

Visual tests are routed by `@type:visual`, not by priority, so they carry **no `@level`**:

```typescript
tag: [
    '@fg:example',      // required — feature group (decides the CI job: {feature}-visual)
    '@type:visual',     // required — keeps the test out of the functional stages
    '@fmap:f01t002',    // required — feature-map entry
    '@tid:0004',        // required — assigned by `npm run tests:validation`
]
```

### One state per step

A visual test may cover a sequence of related UI states — one `test.step` and one screenshot per state:

```typescript
const SNAPSHOTS = {
    ITEMS_LIST:          'items-list.png',
    ADD_ITEM_FORM:       'add-item-form.png',
    ITEMS_AFTER_CANCEL:  'items-list-after-cancel.png',
} as const;

test('Items page visual regression', { tag: ['@fg:items', '@type:visual', '@fmap:f03t001'] }, async ({ page, pomItemsPage }) => {
    await pomItemsPage.goto();
    await waitForLoaded(pomItemsPage.tableItems);

    await test.step('Visual: items list', async () => {
        await expect(page).toHaveScreenshot(SNAPSHOTS.ITEMS_LIST, { mask: [pomItemsPage.tableRows] });
    });

    await test.step('Visual: add item form', async () => {
        await pomItemsPage.stepOpenAddItemForm();
        await expect(page).toHaveScreenshot(SNAPSHOTS.ADD_ITEM_FORM);
    });

    await test.step('Visual: items list after cancel', async () => {
        await pomItemsPage.formAddItem.stepCancel();
        await expect(page).toHaveScreenshot(SNAPSHOTS.ITEMS_AFTER_CANCEL, { mask: [pomItemsPage.tableRows] });
    });
});
```

Name screenshots descriptively — the name becomes the file name and appears in the report.
As in functional tests, locators stay in POMs.

---

## SNAPSHOTS Constant Convention

Every visual spec declares, at the top, a `SNAPSHOTS` object listing every PNG it produces, and uses its keys in
every `toHaveScreenshot()` call:

```typescript
const SNAPSHOTS = {
    ITEMS_LIST:    'items-list.png',
    ADD_ITEM_FORM: 'add-item-form.png',
} as const;

await expect(page).toHaveScreenshot(SNAPSHOTS.ITEMS_LIST, { mask: [...] });   // ✅
await expect(page).toHaveScreenshot('items-list.png');                        // ❌ string literal
```

**Rules**
- every key is used in at least one `toHaveScreenshot()` call of that file;
- every `toHaveScreenshot()` call uses `SNAPSHOTS.KEY`;
- removing a step removes its key **and** its PNG.

It makes the PNGs a spec owns obvious, and orphan detection automatable.

---

## Snapshot Integrity Check

```bash
npm run visual:check
```

Cross-references `SNAPSHOTS` constants, `toHaveScreenshot()` calls and PNGs on disk:

| Check | Severity | Description |
|---|---|---|
| Orphaned PNG | Error | PNG on disk that no spec declares in `SNAPSHOTS` |
| Undeclared call | Error | `toHaveScreenshot('literal.png')` instead of `SNAPSHOTS.KEY` |
| Missing key | Error | `toHaveScreenshot(SNAPSHOTS.FOO)` — `FOO` not in `SNAPSHOTS` |
| Unused key | Warning | Key declared but never used |
| Missing PNG | Warning | Declared but no baseline on disk yet |

Exit code `0` when clean or warnings only (e.g. baselines not generated yet), `1` on errors. Run it after removing
a step and before committing; it is cheap enough for a pre-commit hook or a CI job.

```
Orphaned PNG files (on disk but not declared in any SNAPSHOTS constant):
  ✗ src/snapshots/visual/items/old-step-chromium.png
  → Delete these files or add them back to a SNAPSHOTS constant.
```

---

## Generating Baselines

Baselines must come from the **same environment CI renders in**: the Linux Playwright Docker image set in
`.gitlab-ci.yml` (`PLAYWRIGHT_IMAGE`, e.g. `mcr.microsoft.com/playwright:v1.63.0-jammy`). Its version must match
`@playwright/test` in `package.json` — bump both together.

From the repo root, with `.env.secret` filled in (it is mounted with the repo):

```bash
docker run --rm -it --ipc=host \
  -v "$PWD":/work -v /work/node_modules -w /work \
  -e ENV=QA -e CI=true \
  mcr.microsoft.com/playwright:v1.63.0-jammy \
  bash -c "npm ci && npx playwright test src/tests/visual/ --project=chromium --update-snapshots"
```

- `-v /work/node_modules` keeps the container's Linux `node_modules` separate from yours.
- `CI=true` runs headless with the CI settings (the config enables headless only on CI).
- `--update-snapshots` writes missing and failing screenshots; use `--update-snapshots=all` to rewrite every one.
- Limit it to one spec or folder to regenerate only what changed, e.g. `src/tests/visual/example/`.
- If the environment is private, add the proxy variables (`-e USE_PROXY=true -e PROXY_SERVER=...`) and make the
  tunnel reachable from the container (`host.docker.internal` on Docker Desktop).

Then review and commit:

```bash
git status src/snapshots/          # new / changed PNGs
open src/snapshots/visual/example/todo-empty-chromium.png   # look at every one
git add src/snapshots/ && git commit -m "test: add visual baselines for <page>"
npm run visual:check               # should be all clear now
```

> Never commit baselines generated by a plain `npx playwright test --update-snapshots` on macOS/Windows: fonts and
> anti-aliasing differ and CI will fail on every screenshot.

### Normal run

```bash
npx playwright test src/tests/visual/          # compare against the baselines
```

Locally on macOS/Windows small rendering differences may push a screenshot over the threshold — that is expected;
the reference run is the one in Docker / CI.

---

## Writing Visual Tests

1. **Create the spec** in `src/tests/visual/{feature}/{page}.visual.spec.ts`, with the `SNAPSHOTS` constant and the
   tags above (leave `@tid` out and run `npm run tests:validation`).
2. **Wait until the page is stable** before the first screenshot — data loaded, spinners gone:
   ```typescript
   await waitForLoaded(pomItemsPage.tableItems);              // data-loading="false"
   await expect(pomItemsPage.tableRows.first()).toBeVisible();
   ```
   `toHaveScreenshot()` itself retries until two consecutive screenshots match, but it cannot know that data is
   still on its way.
3. **Make the data deterministic** — create exactly the objects the screenshot shows (API setup + cleanup), sort
   lists, filter to your run's objects, or mask the dynamic regions.
4. **Pick the scope**:
   ```typescript
   await expect(page).toHaveScreenshot(SNAPSHOTS.FULL);                         // viewport
   await expect(page).toHaveScreenshot(SNAPSHOTS.FULL_PAGE, { fullPage: true }); // whole scrollable page
   await expect(pomItemsPage.sidebar).toHaveScreenshot(SNAPSHOTS.SIDEBAR);      // one element
   ```
5. **Generate the baselines in Docker** and commit them with the spec.
6. **Add the CI job** `{feature}-visual` if the feature group has none (`npm run tests:validation` tells you).

---

## Masking Dynamic Content

Dates, user-specific data, counters and live data change between runs. `mask` paints a solid box over them:

```typescript
await expect(page).toHaveScreenshot(SNAPSHOTS.ITEMS_LIST, {
    mask: [
        pomItemsPage.tableRows,          // whole rows of live data
        pomItemsPage.cellLastUpdated,    // a date column
        pomItemsPage.badgeCount,         // a counter
    ],
});
```

- Mask whole rows when a table shows live data; mask sub-elements when only part of a component is dynamic.
- Prefer masking to cropping — masking keeps the layout under test.
- Static chrome (headers, navigation, toolbars, empty forms, modal frames) needs no mask.
- Use `stylePath` (a CSS file hiding volatile elements, e.g. a clock or an ad banner) when many screenshots share
  the same dynamic parts.

---

## Configuration

Global settings in `playwright.config.js`:

```js
expect: {
    toHaveScreenshot: {
        maxDiffPixelRatio: 0.02,   // fail if more than 2% of the pixels differ
        animations: 'disabled',    // freeze CSS animations/transitions
    },
},
snapshotDir: './src/snapshots',
snapshotPathTemplate: '{snapshotDir}/{testFileDir}/{arg}-{projectName}{ext}',
```

The `chromium` project sets a fixed viewport (1600×1200) and locale (`en-GB`) — changing either changes every
screenshot, so regenerate all baselines when you do.

Per-screenshot overrides:

```typescript
await expect(page).toHaveScreenshot(SNAPSHOTS.LOGO, { maxDiffPixelRatio: 0 });   // pixel-perfect
await expect(page).toHaveScreenshot(SNAPSHOTS.CHART, { maxDiffPixels: 500 });    // absolute pixel budget
```

Loosen thresholds only as a last resort, with a comment saying why.

---

## CI Integration

Visual tests run in the `test-visual` stage:

```
security → test-critical-high → test-medium-low → test-release → test-visual → report
```

- **Functional stages** (`{feature}-ch`, `{feature}-ml`) grep with `(?!.*@type:visual)` — visual tests are excluded.
- **Visual stage** (`{feature}-visual`) greps `(?=.*@fg:{feature})(?=.*@type:visual)` — only visual tests.

One job per feature group, declared in the *FEATURE GROUPS* block of `.gitlab-ci.yml`:

```yaml
example-visual:          { extends: .test_visual,        variables: { FEATURE_GROUP: "example" } }
```

The job image is `PLAYWRIGHT_IMAGE` — the same one you generate baselines with. Baselines are read from the
repository; a visual test without a committed baseline fails. Baselines are **never updated by CI**: a human reviews
the diff and commits the new PNGs.

---

## Reviewing Failures

```bash
npx playwright show-report        # local
```

In CI, open the merged report from the `publish-report` job artifacts (`playwright-report/index.html`). A failed
screenshot shows **Expected**, **Actual** and **Diff** (changed pixels in red), plus a side-by-side slider.

```
Visual test fails
      │
      ├── Regression (unintended)?  → fix the code, re-run
      │
      ├── Intentional UI change?    → regenerate the baseline in Docker, review each PNG, commit
      │
      └── Noise (dates, data, fonts)? → mask it / make the data deterministic; check the baseline was made in Docker
```

---

## Checklist for New Visual Tests

**Before writing**
- [ ] UI states worth capturing identified (page at rest, modal open, form filled…)
- [ ] Dynamic elements identified (rows, dates, counters, avatars)

**Writing**
- [ ] File in `src/tests/visual/{feature}/`, name ending in `.visual.spec.ts`
- [ ] Tags: `@fg`, `@type:visual`, `@fmap` (no `@level`); `@tid` from `npm run tests:validation`
- [ ] `SNAPSHOTS` constant at the top, one key per screenshot; calls use `SNAPSHOTS.KEY` only
- [ ] Page waited on (data loaded) before the first screenshot
- [ ] One `test.step` per UI state, descriptive screenshot names
- [ ] Dynamic content masked or made deterministic; created data cleaned up
- [ ] Locators in POMs, not in the spec

**After writing**
- [ ] `npm run visual:check` → only "missing PNG" warnings
- [ ] Baselines generated **in the CI Docker image**, each PNG reviewed
- [ ] `npm run visual:check` → all clear
- [ ] Baselines committed with the spec
- [ ] CI job `{feature}-visual` exists

**Removing a step**
- [ ] `SNAPSHOTS` key removed, PNG deleted, `npm run visual:check` clear

**False failures in CI**
- [ ] Baselines generated in the same image/version as CI?
- [ ] New dynamic content to mask?
- [ ] Threshold changes only as a last resort, documented
