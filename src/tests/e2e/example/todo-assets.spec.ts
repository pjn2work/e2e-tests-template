import { test, expect } from '../../../fixtures/baseTest';
import { AssetFile } from '../../../pom/constants';
import { compareFiles } from '../../../utils/fileCompare';

/*
 * EXAMPLE spec showing how tests use asset files (src/assets/, registered in AssetFile):
 *  - an input file drives the data the test enters;
 *  - the state the app produces is saved under testInfo.outputPath() and compared with an expected asset,
 *    where <DONTCARE> covers values that change on every run (here, the generated ids).
 * Delete it with the rest of the demo once your first real spec exists.
 *
 * Test plan — features exercised
 * ─────────────────────────────
 *  Example
 *    • Add todos from a data file
 *    • Saved todo list matches the expected file
 */

test('Todos added from a file are saved as expected', {
  tag: [
    '@level:high',
    '@fg:example',
    '@fmap:f01t003',
    '@tid:0005',
  ],
}, async ({ pomTodoPage }, testInfo) => {
  // 1. Add the todos listed in the input asset, and complete the first one
  await pomTodoPage.goto();
  const titles = await pomTodoPage.stepAddTodosFromFile(AssetFile.EXAMPLE_TODOS);
  await pomTodoPage.stepCompleteTodo(titles[0]);
  await pomTodoPage.stepValidateItemsLeft(titles.length - 1);

  // 2. Save what the app stored and compare it with the expected asset
  const actualFile = testInfo.outputPath('todos-actual.json');
  await pomTodoPage.stepSaveStoredTodos(actualFile);
  await testInfo.attach('todos-actual.json', { path: actualFile, contentType: 'application/json' });

  const { match, differences } = compareFiles(AssetFile.EXAMPLE_TODOS_EXPECTED, actualFile);
  expect(match, `Saved todos differ from the expected file:\n${differences.join('\n')}`).toBe(true);
});
