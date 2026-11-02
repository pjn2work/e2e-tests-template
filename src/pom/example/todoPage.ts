import * as fs from 'fs';
import * as path from 'path';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { BASE_URL, PagePath } from '../urls';
import { escapeRegex, step } from '../common';

/**
 * EXAMPLE POM for the public TodoMVC demo app (the template's default BASE_URL), so the template runs
 * out of the box. Delete `src/pom/example/` and `src/tests/e2e/example/` once your first real POM exists.
 *
 * Conventions shown here:
 *  - locators are readonly properties created in the constructor (never in spec files);
 *  - actions are `step*` methods: `@step('...')` for static labels, `test.step(\`...${x}\`)` for dynamic ones;
 *  - `goto()` navigates and verifies the URL.
 */
export class TodoPage {
  readonly page: Page;
  readonly testInfo?: TestInfo;

  readonly inputNewTodo: Locator;
  readonly listItems: Locator;
  readonly counter: Locator;
  readonly btnClearCompleted: Locator;

  constructor(page: Page, testInfo?: TestInfo) {
    this.page = page;
    this.testInfo = testInfo;

    this.inputNewTodo = page.getByPlaceholder('What needs to be done?');
    this.listItems = page.getByTestId('todo-item');
    this.counter = page.getByTestId('todo-count');
    this.btnClearCompleted = page.getByRole('button', { name: 'Clear completed' });
  }

  async goto() {
    await this.page.goto(BASE_URL + PagePath.HOME);
    await expect(this.page).toHaveURL(new RegExp('^' + escapeRegex(BASE_URL)));
  }

  item(name: string): Locator {
    return this.listItems.filter({ hasText: name });
  }

  async stepAddTodo(name: string) {
    await test.step(`Add todo "${name}"`, async () => {
      await this.inputNewTodo.fill(name);
      await this.inputNewTodo.press('Enter');
      await expect(this.item(name)).toBeVisible();
    });
  }

  /** Adds one todo per title listed in a JSON asset file (an array of strings). Returns the titles. */
  async stepAddTodosFromFile(file: string): Promise<string[]> {
    return test.step(`Add todos from ${path.basename(file)}`, async () => {
      const titles: string[] = JSON.parse(fs.readFileSync(file, 'utf-8'));
      for (const title of titles) {
        await this.stepAddTodo(title);
      }
      return titles;
    });
  }

  /**
   * Writes the todo list the app saved (browser localStorage) to `outputPath`, so it can be compared with an
   * expected asset — the same pattern as saving a downloaded export and comparing it.
   */
  async stepSaveStoredTodos(outputPath: string) {
    await test.step(`Save stored todos to ${path.basename(outputPath)}`, async () => {
      const stored = await this.page.evaluate(() => localStorage.getItem('react-todos'));
      fs.writeFileSync(outputPath, JSON.stringify(JSON.parse(stored ?? '[]'), null, 2));
    });
  }

  async stepCompleteTodo(name: string) {
    await test.step(`Complete todo "${name}"`, async () => {
      await this.item(name).getByRole('checkbox').check();
      await expect(this.item(name)).toHaveClass(/completed/);
    });
  }

  @step('Clear completed todos')
  async stepClearCompleted() {
    await this.btnClearCompleted.click();
    await expect(this.btnClearCompleted).toBeHidden();
  }

  async stepValidateItemsLeft(count: number) {
    await test.step(`Validate ${count} item(s) left`, async () => {
      await expect(this.counter).toContainText(`${count} item`);
    });
  }
}
