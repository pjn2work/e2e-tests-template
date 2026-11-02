import * as crypto from 'crypto';

// Re-export centralized logging utilities
export { log, logError, logWarn } from './logging';

/**
 * A short random string generated once per test-runner process.
 * Prefix the names of the objects tests create with it, so every run leaves a unique "trace ID":
 * cleanup can be scoped to the current run and logs are easy to correlate.
 *
 * Example: "E2E.a3k9."
 */
export const RUN_PREFIX = 'E2E.' + genRandomString(4) + '.';

/**
 * Generates a random alphanumeric string of a specific length.
 * The first character is always a lowercase letter.
 */
export function genRandomString(length: number): string {
  if (length <= 0) return '';

  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const alphanumeric = letters + '0123456789';

  let result = letters.charAt(Math.floor(Math.random() * letters.length));
  for (let i = 1; i < length; i++) {
    result += alphanumeric.charAt(Math.floor(Math.random() * alphanumeric.length));
  }
  return result;
}

/**
 * Generates a unique email address for a new test user, using plus-addressing on a shared test inbox.
 * TODO(template): set `TEST_EMAIL_DOMAIN` / `TEST_EMAIL_USER` for your test inbox.
 *
 * @example genEmailAddress() // "qa+QA.k3j9x2a@example.com"
 */
export function genEmailAddress(suffix: string = ''): string {
  const user = process.env.TEST_EMAIL_USER || 'qa';
  const domain = process.env.TEST_EMAIL_DOMAIN || 'example.com';
  return `${user}+${process.env.ENV}.${suffix.trim() || genRandomString(7)}@${domain}`;
}

function base32ToBuffer(base32: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = base32.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of cleaned) {
    const index = alphabet.indexOf(char);
    if (index === -1) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function genTotpCode(key: Buffer): string {
  const timeStep = Math.floor(Math.floor(Date.now() / 1000) / 30);

  const timeBuffer = Buffer.alloc(8);
  timeBuffer.writeUInt32BE(0, 0);
  timeBuffer.writeUInt32BE(timeStep, 4);

  const hmacResult = crypto.createHmac('sha1', key).update(timeBuffer).digest();
  const offset = hmacResult[hmacResult.length - 1] & 0xf;
  const codeBin = (
      (hmacResult[offset] & 0x7f) << 24 |
      (hmacResult[offset + 1] & 0xff) << 16 |
      (hmacResult[offset + 2] & 0xff) << 8 |
      (hmacResult[offset + 3] & 0xff)
  );

  return (codeBin % 1000000).toString().padStart(6, '0');
}

/** Current 6-digit TOTP (2FA) code from a hexadecimal seed. */
export function genOtpCodeFromHexSeed(hexSeed: string): string {
  return genTotpCode(Buffer.from(hexSeed, 'hex'));
}

/** Current 6-digit TOTP (2FA) code from a Base32 seed (the format in `otpauth://` URIs). */
export function genOtpCodeFromB32Seed(b32Seed: string): string {
  return genTotpCode(base32ToBuffer(b32Seed));
}

/** Date `daysFromNow` days ahead, formatted like "March 3rd, 2027". */
export function getFormattedFutureDate(daysFromNow: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysFromNow);
  const month = d.toLocaleString('en-US', { month: 'long' });
  const day = d.getDate();
  const suffixes: Record<number, string> = { 1: 'st', 2: 'nd', 3: 'rd' };
  const suffix = (day >= 11 && day <= 13) ? 'th' : (suffixes[day % 10] ?? 'th');
  return `${month} ${day}${suffix}, ${d.getFullYear()}`;
}
