import { test, type TestInfo } from '@playwright/test';
import { logWarn } from './logging';

const CLEANUP_ACTION_TIMEOUT = 29_000;

// Hook timeout already granted to cleanup actions, per running test/hook
const extendedTimeouts = new WeakMap<TestInfo, number>();

/**
 * Runs one teardown action as a `[cleanup]` step. It never fails the test:
 *  - an error, a `false` result (cleanup helpers return `false` when the cleanup did not happen), or
 *    an action running longer than `timeoutMs`, is logged as a warning attached to the report (so it
 *    is visible in CI, where plain logs are suppressed) and the next cleanup action still runs;
 *  - the running hook's timeout is extended by `timeoutMs`, so a slow cleanup can't turn into a
 *    "timeout exceeded while running afterEach" failure either.
 *
 * Call it from `test.afterEach` / `test.afterAll`, never from inside the test body: after hooks
 * still run when the test fails or times out, a try/finally inside the test does not.
 *
 * @example
 * test.afterEach(async ({ apiTargets }) => {
 *     for (const [name, id] of createdTargets) {
 *         await runCleanup(`delete target "${name}"`, () => apiTargets.deleteTargetByIdOrName(id, name));
 *     }
 *     createdTargets.clear();
 * });
 */
export async function runCleanup(label: string, action: () => Promise<unknown>, timeoutMs = CLEANUP_ACTION_TIMEOUT): Promise<void> {
    const testInfo = test.info();
    if (testInfo.timeout > 0) {  // 0 = timeouts disabled (e.g. --debug)
        const hookTimeout = (extendedTimeouts.get(testInfo) ?? testInfo.timeout) + timeoutMs;
        extendedTimeouts.set(testInfo, hookTimeout);
        testInfo.setTimeout(hookTimeout);
    }

    await test.step(`[cleanup] ${label}`, async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
        });
        try {
            const result = await Promise.race([action(), timeout]);
            if (result === false) {
                logWarn(`⚠️[cleanup] ${label} failed: the cleanup helper reported a failure (details in its log, set VERBOSE=true in CI)`, testInfo);
            }
        } catch (e) {
            logWarn(`⚠️[cleanup] ${label} failed: ${e instanceof Error ? e.message : e}`, testInfo);
        } finally {
            clearTimeout(timer);
        }
    });
}
