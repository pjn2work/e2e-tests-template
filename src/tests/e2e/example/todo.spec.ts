import { test } from '../../../fixtures/baseTest';
import { RUN_PREFIX } from '../../../utils/common';

/*
 * EXAMPLE spec against the public TodoMVC demo (the template's default BASE_URL) — delete it once your first
 * real spec exists. It shows the expected shape: tags, a feature list, POM fixtures, steps only in POMs.
 *
 * Test plan — features exercised
 * ─────────────────────────────
 *  Example
 *    • Add todos
 *    • Complete and clear todos
 */

test('Add, complete and clear todos', {
  tag: [
    '@level:critical',
    '@smoke',
    '@fg:example',
    '@fmap:f01t001',
    '@tid:0001',
  ],
  annotation: [
    { type: 'issue', description: 'https://your-tracker/browse/PROJ-1' },
  ],
}, async ({ pomTodoPage }) => {
  const first = `${RUN_PREFIX}buy milk`;
  const second = `${RUN_PREFIX}write e2e tests`;

  // 1. Add two todos
  await pomTodoPage.goto();
  await pomTodoPage.stepAddTodo(first);
  await pomTodoPage.stepAddTodo(second);
  await pomTodoPage.stepValidateItemsLeft(2);

  // 2. Complete one and clear it
  await pomTodoPage.stepCompleteTodo(first);
  await pomTodoPage.stepValidateItemsLeft(1);
  await pomTodoPage.stepClearCompleted();
});
