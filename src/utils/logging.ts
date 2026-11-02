import type { TestInfo } from '@playwright/test';

// Centralized logging utilities - suppress logs in CI unless VERBOSE=true
const isCI = process.env.CI === 'true' || process.env.GITLAB_CI === 'true';
const shouldLog = !isCI || process.env.VERBOSE === 'true';

/**
 * Internal helper to handle logging logic
 */
function createLogger(consoleFn: (message: string) => void, attachmentName: string) {
  return (message: string, testInfo?: TestInfo): void => {
    if (testInfo) {
      testInfo.attach(attachmentName, {
        body: message,
        contentType: 'text/plain'
      });
    }

    if (shouldLog) {
      consoleFn(message);
    }
  };
}

/**
 * Log a message. If testInfo is provided, the log will also
 * be attached to the Playwright HTML report.
 *
 * @example
 * log('Simple message');
 * log('Message with testInfo', testInfo);
 */
export const log = createLogger(console.log, 'Log');

/**
 * Log an error message. If testInfo is provided, the error will also
 * be attached to the Playwright HTML report.
 *
 * @example
 * logError('Error message');
 * logError('Error message', testInfo);
 */
export const logError = createLogger(console.error, 'Error');

/**
 * Log a warning message. If testInfo is provided, the warning will also
 * be attached to the Playwright HTML report.
 *
 * @example
 * logWarn('Warning message');
 * logWarn('Warning message', testInfo);
 */
export const logWarn = createLogger(console.warn, 'Warning');
