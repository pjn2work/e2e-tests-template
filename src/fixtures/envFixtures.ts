import {
  type Environments,
  fromEnvGetEmail,
  fromEnvGetEnvironment,
  fromEnvGetPassword,
} from '../pom/constants';

export interface EnvFixtures {
  envEnvironment: Environments;
  envEmail: string;
  envPassword: string;
}

export const envFixtures: Parameters<typeof import('@playwright/test').test.extend<EnvFixtures>>[0] = {
  envEnvironment: async ({ }, use) => {
    await use(fromEnvGetEnvironment());
  },

  envEmail: async ({ }, use) => {
    await use(fromEnvGetEmail());
  },

  envPassword: async ({ }, use) => {
    await use(fromEnvGetPassword());
  },
};
