import { test, expect } from '@playwright/test';
import { runCleanup } from '../../utils/cleanup';

test.describe('runCleanup', () => {
  test('a failing action is logged and never throws', async () => {
    await runCleanup('throwing action', async () => {
      throw new Error('boom');
    });

    const warning = test.info().attachments.find(a => a.name === 'Warning');
    expect(warning?.body?.toString()).toContain('throwing action failed: boom');
  });

  test('an action resolving to false is reported as a failed cleanup', async () => {
    await runCleanup('helper reporting failure', async () => false);

    const warning = test.info().attachments.find(a => a.name === 'Warning');
    expect(warning?.body?.toString()).toContain('helper reporting failure failed');
  });

  test('an action resolving to true or nothing is not reported', async () => {
    await runCleanup('helper reporting success', async () => true);
    await runCleanup('helper returning nothing', async () => {});

    expect(test.info().attachments.filter(a => a.name === 'Warning')).toHaveLength(0);
  });

  test('a hanging action is abandoned after its time cap', async () => {
    const start = Date.now();
    await runCleanup('hanging action', () => new Promise(() => { /* never settles */ }), 200);

    expect(Date.now() - start).toBeLessThan(5_000);
    const warning = test.info().attachments.find(a => a.name === 'Warning');
    expect(warning?.body?.toString()).toContain('hanging action failed: timed out after 200ms');
  });

  test('each action extends the timeout by its time cap', async () => {
    const initial = test.info().timeout;
    await runCleanup('first', async () => {}, 1_000);
    await runCleanup('second', async () => {}, 2_000);

    expect(test.info().timeout).toBe(initial + 3_000);
  });

  test('later actions still run after one fails', async () => {
    const ran: string[] = [];
    await runCleanup('first', async () => { throw new Error('boom'); });
    await runCleanup('second', async () => { ran.push('second'); });

    expect(ran).toEqual(['second']);
  });
});
