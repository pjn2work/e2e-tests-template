import { emailUtils } from '@bhavinkumarvegad/playwright-email-utils';
import { log, logError } from './logging';

/*
 * Optional: reads emails sent by the app (sign-up confirmations, password resets, invites…) from a test
 * Gmail inbox through the Gmail API. Needs GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN in
 * `.env.secret`. Delete this file (and the dependency) if your app sends no emails worth testing.
 */

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export type EmailOptions = {
    /** Sender to match. TODO(template): your app's notification sender, or set `EMAIL_FROM`. */
    from?: string;
    subjectFilter?: string;
    /** Only consider emails received after this instant (ms since epoch). */
    afterTimestamp?: number;
    maxWaitMs?: number;
};

function formatDateTime(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Polls the test inbox for an email addressed to `email` and returns the first URL in its body.
 * Each test user should have a unique address (see `genEmailAddress`), so the `to` filter isolates this test's mail.
 */
export async function getUrlFromEmail(email: string, options: EmailOptions = {}): Promise<string> {
    const config = {
        clientId: process.env.GMAIL_CLIENT_ID!,
        clientSecret: process.env.GMAIL_CLIENT_SECRET!,
        refreshToken: process.env.GMAIL_REFRESH_TOKEN!,
    };

    const maxWaitTime = options.maxWaitMs ?? 30_000;
    const retryInterval = 2_000;
    const startTime = Date.now();
    const from = options.from ?? process.env.EMAIL_FROM;
    // Subtract a small buffer for clock skew between the app server and the test runner.
    const afterTime = formatDateTime(new Date((options.afterTimestamp ?? Date.now() - 60 * 60_000) - 2_000));

    log(`✉️ Polling for email sent to ${email}${options.subjectFilter ? ` (subject ~ "${options.subjectFilter}")` : ''} after ${afterTime}...`);

    while (Date.now() - startTime < maxWaitTime) {
        try {
            const emailMessage = await emailUtils.getEmail.fromGmail(config, {
                ...(from ? { from } : {}),
                to: email,
                ...(options.subjectFilter ? { subject: options.subjectFilter } : {}),
                afterTime,
            });

            const url = emailMessage?.body?.match(/(https?:\/\/[^\s]+)/)?.[0];
            if (url) {
                log(`✅ Email received: "${emailMessage.subject}" — URL: ${url}`);
                return url;
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // Auth/config errors won't be fixed by retrying
            if (['deleted_client', 'invalid_client', 'invalid_grant'].some(e => message.includes(e))) {
                logError(`⚠️ Email check failed for ${email}: ${message}`);
                throw new Error(`Email check failed for ${email}: ${message}`);
            }
            log(`⚠️ Transient error for ${email}: ${message}. Retrying...`);
        }

        await delay(retryInterval);
    }

    const message = `Timeout: no email found for ${email} after ${maxWaitTime / 1000} seconds.`;
    logError(`❌ ${message}`);
    throw new Error(message);
}
