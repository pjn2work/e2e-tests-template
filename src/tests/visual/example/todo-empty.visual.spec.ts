import { test, expect } from '../../../fixtures/baseTest';

/*
 * EXAMPLE visual regression spec against the public TodoMVC demo (the template's default BASE_URL) —
 * delete it once your first real visual spec exists. See src/docs/visual-testing.md.
 *
 * The baseline PNG is NOT committed with the template: generate it in the same Linux Playwright Docker
 * image CI uses (see "Generating baselines" in src/docs/visual-testing.md), otherwise font rendering differs
 * and the comparison fails in CI. Until then this test fails with "A snapshot doesn't exist".
 *
 * Test plan — features exercised
 * ─────────────────────────────
 *  Example
 *    • Empty todo list
 */

// All snapshot filenames produced by this spec.
// Use these constants in every toHaveScreenshot() call — never use string literals directly.
// Run `npm run visual:check` to detect orphaned or missing baseline PNGs.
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
            // Mask dynamic regions (dates, counters, avatars…) so they never cause diffs
            mask: [],
        });
    });
});
