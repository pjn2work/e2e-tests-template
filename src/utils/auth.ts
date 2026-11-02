import * as fs from 'fs';
import { type Page } from '@playwright/test';
import { AUTH_MAX_AGE_MINUTES, AUTH_SESSION_COOKIE } from '../pom/constants';

const SAFETY_BUFFER_SECONDS = 30 * 60;  // a session must stay valid for at least the next 30 minutes

/**
 * Tells whether the saved session file can be reused:
 *  - with `AUTH_SESSION_COOKIE` set: the cookie exists and does not expire within the next 30 minutes;
 *  - otherwise: the file is younger than `AUTH_MAX_AGE_MINUTES`.
 */
export function isAuthStillValid(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) {
      return false;
    }

    if (!AUTH_SESSION_COOKIE) {
      const ageMinutes = (Date.now() - fs.statSync(filePath).mtimeMs) / 60_000;
      return ageMinutes < AUTH_MAX_AGE_MINUTES;
    }

    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const cookie = data.cookies?.find((c: { name: string; expires?: number }) => c.name === AUTH_SESSION_COOKIE);
    if (!cookie) {
      return false;
    }
    if (cookie.expires === undefined || cookie.expires === -1) {
      return true;  // session cookie without expiry
    }
    return cookie.expires > Date.now() / 1000 + SAFETY_BUFFER_SECONDS;
  } catch (error) {
    console.error(`Error reading or parsing auth file "${filePath}":`, error);
    return false;
  }
}

/** Saves the browser storage state (cookies + local storage) so every test starts logged in. */
export async function saveUserSession(page: Page, authFile: string) {
  fs.mkdirSync(authFile.substring(0, authFile.lastIndexOf('/')), { recursive: true });
  console.log(`💾 Saving authentication at [${authFile}]...`);
  await page.context().storageState({ path: authFile });
}

/** Writes an empty session (no cookies) — used when `SKIP_AUTH=true`. */
export function saveEmptySession(authFile: string) {
  fs.mkdirSync(authFile.substring(0, authFile.lastIndexOf('/')), { recursive: true });
  fs.writeFileSync(authFile, JSON.stringify({ cookies: [], origins: [] }, null, 2));
}
