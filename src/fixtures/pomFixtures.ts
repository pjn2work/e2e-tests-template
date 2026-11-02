import { LoginPage } from '../pom/authentication/loginPage';
import { TodoPage } from '../pom/example/todoPage';

/*
 * Every POM gets a `pom*` fixture so tests receive it ready to use. Add one entry to the interface and one
 * to the object for each new POM class (constructor signature: `(page, testInfo)`).
 */
export interface PomFixtures {
  pomLoginPage: LoginPage;
  pomTodoPage: TodoPage;
}

export const pomFixtures: Parameters<typeof import('@playwright/test').test.extend<PomFixtures>>[0] = {
  pomLoginPage: async ({ page }, use, testInfo) => {
    await use(new LoginPage(page, testInfo));
  },

  pomTodoPage: async ({ page }, use, testInfo) => {
    await use(new TodoPage(page, testInfo));
  },
};
