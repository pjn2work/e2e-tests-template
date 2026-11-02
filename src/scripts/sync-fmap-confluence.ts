#!/usr/bin/env ts-node
/**
 * Syncs the @fmap → @tid mapping from the test files to a feature-map table on a Confluence page.
 * Setup guide: src/docs/fmap-confluence-sync.md
 *
 * What it does:
 *   - Fills the "testId" column of each feature-map row with the @tid of every test tagged with its @fmap.
 *   - Numbers new rows: add a row with Action filled in and fmap left blank, and the next free ID for that
 *     feature (fNNtNNN) is written into it.
 *   - Writes/refreshes an "E2E Test Coverage Summary" table (coverage per feature × business impact, plus the
 *     next free fmap per feature) at the end of the page.
 *   - Warns about duplicate fmaps/actions, placeholder rows, and @fmap tags in tests that have no row.
 *
 * Authentication: OAuth 2.0 (3LO) — register an app at https://developer.atlassian.com/console/myapps/
 * (many Atlassian orgs block API-token Basic auth; 3LO + the v2 API works with granular scopes).
 *
 * Environment variables (in .env.secret or the shell — see .env.example):
 *   ATLASSIAN_CLIENT_ID          (required) OAuth app client ID
 *   ATLASSIAN_CLIENT_SECRET      (required) OAuth app client secret
 *   CONFLUENCE_FMAP_PAGE_ID      (required) ID of the page holding the feature-map table (the number in
 *                                .../wiki/spaces/KEY/pages/<ID>/...)
 *   CONFLUENCE_SITE              your site, e.g. "yourorg.atlassian.net" — used to look up the cloud ID
 *   CONFLUENCE_CLOUD_ID          the site's cloud ID (skips the lookup); one of SITE / CLOUD_ID is required
 *   CONFLUENCE_OAUTH_PORT        local port of the OAuth callback (default 53917) — the app's callback URL
 *                                must be http://localhost:<port>/callback
 *   CONFLUENCE_TOKEN_FILE        where OAuth tokens are stored (default .confluence-oauth.json, gitignored)
 *   CONFLUENCE_FMAP_TABLE_MARKER text of a header cell that identifies the feature-map table (default "fmap")
 *   CONFLUENCE_COL_FEATURE / _FMAP / _DOMAIN / _ACTION / _IMPACT / _TESTID
 *                                text a column header must contain (case-insensitive) to be that column.
 *                                Defaults: "feature #", "fmap", "domain", "action", "impact", "testid".
 *                                Domain and Impact are optional columns; the others are required.
 *   CONFLUENCE_SUMMARY_HEADING   heading of the coverage summary section (default "E2E Test Coverage Summary")
 *
 * Usage:
 *   npx ts-node ./src/scripts/sync-fmap-confluence.ts --auth       # one-time OAuth setup
 *   npm run tests:confluence:dryrun                                # preview changes (no write)
 *   npm run tests:confluence                                       # apply + verify
 */

import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as crypto from 'crypto';
import { exec } from 'child_process';
import * as cheerio from 'cheerio';
import dotenv from 'dotenv';

// Same precedence as src/pom/constants.ts: .env, then .env.secret overrides it
dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
dotenv.config({ path: path.resolve(__dirname, '../../.env.secret'), override: true, quiet: true });

// ── Confluence config (env vars — see header) ─────────────────────────────────
const env = (name: string, fallback = ''): string => (process.env[name] ?? '').trim() || fallback;

const PAGE_ID     = env('CONFLUENCE_FMAP_PAGE_ID');
const TOKEN_FILE  = path.resolve(path.join(__dirname, '..', '..'), env('CONFLUENCE_TOKEN_FILE', '.confluence-oauth.json'));
const OAUTH_PORT  = Number(env('CONFLUENCE_OAUTH_PORT', '53917'));
const TABLE_MARKER    = env('CONFLUENCE_FMAP_TABLE_MARKER', 'fmap').toLowerCase();
const SUMMARY_HEADING = env('CONFLUENCE_SUMMARY_HEADING', 'E2E Test Coverage Summary');
const COLUMN_HEADERS = {
  feature: env('CONFLUENCE_COL_FEATURE', 'feature #').toLowerCase(),
  fmap:    env('CONFLUENCE_COL_FMAP', 'fmap').toLowerCase(),
  domain:  env('CONFLUENCE_COL_DOMAIN', 'domain').toLowerCase(),
  action:  env('CONFLUENCE_COL_ACTION', 'action').toLowerCase(),
  impact:  env('CONFLUENCE_COL_IMPACT', 'impact').toLowerCase(),
  testId:  env('CONFLUENCE_COL_TESTID', 'testid').toLowerCase(),
};

function requirePageId(): string {
  if (!PAGE_ID) {
    throw new Error('Missing CONFLUENCE_FMAP_PAGE_ID — the ID of the page holding the feature-map table.');
  }
  return PAGE_ID;
}

/** Resolves the cloud ID from CONFLUENCE_CLOUD_ID, or from CONFLUENCE_SITE via the public tenant_info endpoint. */
async function getApiBase(): Promise<string> {
  let cloudId = env('CONFLUENCE_CLOUD_ID');
  if (!cloudId) {
    const site = env('CONFLUENCE_SITE').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!site) {
      throw new Error('Set CONFLUENCE_SITE (e.g. yourorg.atlassian.net) or CONFLUENCE_CLOUD_ID.');
    }
    const response = await fetch(`https://${site}/_edge/tenant_info`);
    if (!response.ok) {
      throw new Error(`Could not resolve the cloud ID of ${site}: ${response.status} — set CONFLUENCE_CLOUD_ID instead.`);
    }
    cloudId = ((await response.json()) as { cloudId: string }).cloudId;
  }
  return `https://api.atlassian.com/ex/confluence/${cloudId}/wiki`;
}

/** Opens a URL in the default browser (macOS, Windows, Linux). */
function openInBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${cmd} "${url}"`, () => { /* the URL is printed too — ignore failures (e.g. headless machine) */ });
}

// ── OAuth 2.0 3LO ────────────────────────────────────────────────────────────

interface OAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number;
}

function getOAuthClientCreds(): { clientId: string; clientSecret: string } {
  const clientId     = process.env.ATLASSIAN_CLIENT_ID;
  const clientSecret = process.env.ATLASSIAN_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      'Missing ATLASSIAN_CLIENT_ID or ATLASSIAN_CLIENT_SECRET.\n' +
      'Register an OAuth 2.0 (3LO) app at https://developer.atlassian.com/console/myapps/\n' +
      'with scopes: read:page:confluence, write:page:confluence, read:confluence-content.all,\n' +
      'write:confluence-content, read:confluence-space.summary (+ offline_access is requested automatically)\n' +
      'and callback URL: http://localhost:' + OAUTH_PORT + '/callback',
    );
  }
  return { clientId, clientSecret };
}

function loadTokens(): OAuthTokens | null {
  let raw: string;
  try {
    raw = fs.readFileSync(TOKEN_FILE, 'utf-8');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return null;
    throw new Error(`Cannot read token file ${TOKEN_FILE}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Token file ${TOKEN_FILE} contains invalid JSON: ${(err as Error).message}`);
  }
}

function saveTokens(tokens: OAuthTokens): void {
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2));
}

async function exchangeCodeForTokens(code: string): Promise<OAuthTokens> {
  const { clientId, clientSecret } = getOAuthClientCreds();

  const response = await fetch('https://auth.atlassian.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: `http://localhost:${OAUTH_PORT}/callback`,
    }),
  });

  if (!response.ok) {
    throw new Error(`Token exchange failed: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };
}

async function refreshAccessToken(refreshToken: string): Promise<OAuthTokens> {
  const { clientId, clientSecret } = getOAuthClientCreds();

  const response = await fetch('https://auth.atlassian.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Token refresh failed: ${response.status} ${await response.text()}\n` +
      'Run --auth again to re-authorize.',
    );
  }

  const data = await response.json() as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };
}

async function getValidAccessToken(): Promise<string> {
  let tokens = loadTokens();
  if (!tokens) {
    throw new Error('Not authenticated. Run with --auth first.');
  }

  // Refresh if expiring within 60 seconds
  if (Date.now() > tokens.expires_at - 60_000) {
    console.log('  Access token expired, refreshing...');
    tokens = await refreshAccessToken(tokens.refresh_token);
    saveTokens(tokens);
    console.log('  Token refreshed.\n');
  }

  return tokens.access_token;
}

async function runOAuthFlow(): Promise<void> {
  const { clientId } = getOAuthClientCreds();

  const state = crypto.randomBytes(16).toString('hex');
  const authUrl =
    'https://auth.atlassian.com/authorize?' +
    new URLSearchParams({
      audience: 'api.atlassian.com',
      client_id: clientId,
      scope: 'read:page:confluence write:page:confluence read:confluence-content.all write:confluence-content read:confluence-space.summary offline_access',
      redirect_uri: `http://localhost:${OAUTH_PORT}/callback`,
      state,
      response_type: 'code',
      prompt: 'consent',
    }).toString();

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (!req.url?.startsWith('/callback')) {
        res.writeHead(404);
        res.end();
        return;
      }

      const url = new URL(req.url, `http://localhost:${OAUTH_PORT}`);
      const code         = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');

      if (returnedState !== state) {
        res.writeHead(400);
        res.end('State mismatch — possible CSRF. Try again.');
        server.close();
        reject(new Error('OAuth state mismatch'));
        return;
      }

      if (!code) {
        res.writeHead(400);
        res.end('No authorization code received.');
        server.close();
        reject(new Error('No authorization code'));
        return;
      }

      try {
        const tokens = await exchangeCodeForTokens(code);
        saveTokens(tokens);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h2>Authorized successfully. You can close this tab.</h2>');
        console.log('  Tokens saved. You can now run the sync.\n');
        server.close();
        resolve();
      } catch (err) {
        res.writeHead(500);
        res.end('Token exchange failed. Check the console.');
        server.close();
        reject(err);
      }
    });

    server.listen(OAUTH_PORT, () => {
      console.log(`\n  Opening browser for OAuth authorization...\n`);
      console.log(`  If the browser doesn't open, visit:\n  ${authUrl}\n`);
      openInBrowser(authUrl);
    });
  });
}

// ── Confluence REST API (v2, storage format) ──────────────────────────────────

interface ConfluencePage {
  id: string;
  title: string;
  version: { number: number };
  body: { storage: { value: string } };
}

async function getPage(apiBase: string, accessToken: string): Promise<ConfluencePage> {
  const url = `${apiBase}/api/v2/pages/${requirePageId()}?body-format=storage`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to read page: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as {
    id: string;
    title: string;
    version: { number: number };
    body: { storage: { value: string } };
  };

  return data;
}

async function savePage(
  apiBase: string,
  accessToken: string,
  page: ConfluencePage,
  updatedBody: string,
): Promise<ConfluencePage> {
  const nextVersion = page.version.number + 1;

  const response = await fetch(`${apiBase}/api/v2/pages/${requirePageId()}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      id: requirePageId(),
      status: 'current',
      title: page.title,
      version: { number: nextVersion, message: 'sync-fmap: number new rows, update testId column, coverage summary' },
      body: {
        representation: 'storage',
        value: updatedBody,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to update page: ${response.status} ${await response.text()}`);
  }

  return response.json() as Promise<ConfluencePage>;
}

// ── Test file scanning ────────────────────────────────────────────────────────

/** Framework unit tests (src/tests/unit/) carry no feature-map tags — skipped, as in analyze-tests.ts */
const IGNORED_DIRS = ['unit'];

function findSpecFiles(dir: string, root: string = dir): string[] {
  const files: string[] = [];
  for (const item of fs.readdirSync(dir)) {
    const fullPath = path.join(dir, item);
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      if (dir === root && IGNORED_DIRS.includes(item)) continue;
      files.push(...findSpecFiles(fullPath, root));
    }
    else if (item.endsWith('.spec.ts')) files.push(fullPath);
  }
  return files;
}

interface DescribeBlock {
  pos: number;
  tids: string[];
  fmaps: string[];
}

function buildFmapToTids(testsDir: string): Map<string, Set<string>> {
  const fmapToTids = new Map<string, Set<string>>();

  const addMapping = (fmap: string, tid: string) => {
    if (!fmapToTids.has(fmap)) fmapToTids.set(fmap, new Set());
    fmapToTids.get(fmap)!.add(tid);
  };

  const SQ = `'(?:[^'\\\\]|\\\\.)*'`;
  const DQ = `"(?:[^"\\\\]|\\\\.)*"`;
  const BT = '`(?:[^`\\\\]|\\\\.)*`';
  const STR = `(?:${SQ}|${DQ}|${BT})`;

  const describeRegex = new RegExp(
    `test\\.describe(?:\\.\\w+)?\\s*\\(\\s*${STR}\\s*,\\s*\\{[\\s\\S]*?tag\\s*:\\s*\\[([\\s\\S]*?)\\]`,
    'g',
  );
  const testWithTagRegex = new RegExp(
    `\\btest(?:\\.(?:skip|only|fixme|fail))?\\s*\\(\\s*${STR}\\s*,\\s*\\{[\\s\\S]*?tag\\s*:\\s*\\[([\\s\\S]*?)\\]`,
    'g',
  );
  const testNoTagRegex = new RegExp(
    `\\btest(?:\\.(?:skip|only|fixme|fail))?\\s*\\(\\s*${STR}\\s*(?:,\\s*\\{\\s*\\})?\\s*,\\s*async\\s`,
    'g',
  );

  const extractTids  = (s: string) => [...s.matchAll(/@tid:(\d+)/g)].map(m => m[1]);
  const extractFmaps = (s: string) => [...s.matchAll(/@fmap:(f\d+t\d+)/g)].map(m => m[1]);

  for (const filePath of findSpecFiles(testsDir)) {
    const content = fs.readFileSync(filePath, 'utf-8');

    const describeBlocks: DescribeBlock[] = [];
    let dm: RegExpExecArray | null;
    describeRegex.lastIndex = 0;
    while ((dm = describeRegex.exec(content)) !== null) {
      describeBlocks.push({
        pos: dm.index,
        tids: extractTids(dm[1]),
        fmaps: extractFmaps(dm[1]),
      });
    }

    const findCovering = (offset: number): DescribeBlock | undefined =>
      describeBlocks.filter(d => d.pos < offset).pop();

    const testPositions = new Set<number>();
    let tm: RegExpExecArray | null;
    testWithTagRegex.lastIndex = 0;
    while ((tm = testWithTagRegex.exec(content)) !== null) {
      testPositions.add(tm.index);
      const ownTids  = extractTids(tm[1]);
      const ownFmaps = extractFmaps(tm[1]);
      const covering = findCovering(tm.index);
      const allTids  = [...ownTids,  ...(covering?.tids  ?? [])];
      const allFmaps = [...ownFmaps, ...(covering?.fmaps ?? [])];
      for (const fmap of allFmaps)
        for (const tid of allTids)
          addMapping(fmap, tid);
    }

    testNoTagRegex.lastIndex = 0;
    while ((tm = testNoTagRegex.exec(content)) !== null) {
      if (testPositions.has(tm.index)) continue;
      const covering = findCovering(tm.index);
      if (!covering) continue;
      for (const fmap of covering.fmaps)
        for (const tid of covering.tids)
          addMapping(fmap, tid);
    }
  }

  return fmapToTids;
}

// ── Feature table parsing (cheerio, storage format) ───────────────────────────

type Cell = ReturnType<cheerio.CheerioAPI>;

const FMAP_RE    = /^(f\d+)t(\d+)$/;
/** Canonical fNNtNNN format — only used to warn; FMAP_RE still parses other widths */
const FMAP_STRICT_RE = /^f\d{2}t\d{3}$/;
const FEATURE_RE = /^f\d+$/;

interface TableColumns {
  feature: number;
  fmap: number;
  /** -1 when the table has no Domain column (the Feature # is used as the group name) */
  domain: number;
  action: number;
  /** -1 when the table has no Business Impact column (every row counts as "unknown") */
  impact: number;
  testId: number;
  count: number;
}

interface TableRow {
  featureId: string;
  featureGroup: string;
  /** Row has its own Feature # cell but it is empty — feature inherited from the row above */
  featureInherited: boolean;
  fmap: string;
  action: string;
  businessImpact: string;
  /** null when the column is covered by a rowspan from a row above */
  fmapCell: Cell | null;
  testIdCell: Cell | null;
}

function findFeatureTable($: cheerio.CheerioAPI): Cell {
  // Identified by a header cell containing TABLE_MARKER (default "fmap")
  const table = $('table').filter((_i, el) => $(el).find('th').text().toLowerCase().includes(TABLE_MARKER)).first();
  if (!table.length) {
    throw new Error(`Feature mapping table not found (no <th> containing "${TABLE_MARKER}" — see CONFLUENCE_FMAP_TABLE_MARKER)`);
  }
  return table;
}

const printedNotes = new Set<string>();

function resolveColumns($: cheerio.CheerioAPI, table: Cell): TableColumns {
  const headers = table.find('tr').first().children('th, td').toArray()
    .map(el => $(el).text().replace(/\s+/g, ' ').trim().toLowerCase());

  // Each column is the first header (not already taken) containing its CONFLUENCE_COL_* text
  const taken = new Set<number>();
  const find = (key: keyof typeof COLUMN_HEADERS, required: boolean): number => {
    const text = COLUMN_HEADERS[key];
    const idx = headers.findIndex((h, i) => !taken.has(i) && h.includes(text));
    if (idx === -1) {
      if (required) {
        throw new Error(`Feature mapping table: no column header containing "${text}" ` +
          `(set CONFLUENCE_COL_${key.toUpperCase()}). Headers found: ${headers.join(' | ')}`);
      }
      const note = `  Note: no "${text}" column (CONFLUENCE_COL_${key.toUpperCase()}) — treated as absent.`;
      if (!printedNotes.has(note)) console.log(note);
      printedNotes.add(note);
      return -1;
    }
    taken.add(idx);
    return idx;
  };

  // Resolve the most specific headers first so e.g. "feature #" is not taken by a looser match
  const feature = find('feature', true);
  const fmap    = find('fmap', true);
  const testId  = find('testId', true);
  const action  = find('action', true);
  const domain  = find('domain', false);
  const impact  = find('impact', false);
  return { feature, fmap, domain, action, impact, testId, count: headers.length };
}

/**
 * Walks the feature table resolving merged cells: each <td> is placed in the
 * first logical column not still occupied by a rowspan from a row above, so
 * rows with 4, 5 or 6 physical cells all map to the same columns.
 */
function parseFeatureTable($: cheerio.CheerioAPI): TableRow[] {
  const table = findFeatureTable($);
  const cols  = resolveColumns($, table);
  const rows: TableRow[] = [];

  // Remaining rows each column is occupied by a rowspan cell from above
  const carry = new Array<number>(cols.count).fill(0);
  let featureId    = '';
  let featureGroup = '';

  const text = (c: Cell | null) => (c ? c.text().trim() : '');

  table.find('tr').each((_i, tr) => {
    const own = new Array<Cell | null>(cols.count).fill(null);
    let isHeader = false;
    let col = 0;

    for (const el of $(tr).children('td, th').toArray()) {
      if (el.tagName === 'th') isHeader = true;
      while (col < cols.count && carry[col] > 0) col++;
      if (col >= cols.count) break;

      const cell    = $(el);
      const rowspan = Number(cell.attr('rowspan')) || 1;
      const colspan = Number(cell.attr('colspan')) || 1;
      own[col] = cell;
      for (let k = 0; k < colspan && col + k < cols.count; k++) carry[col + k] = rowspan;
      col += colspan;
    }
    for (let c = 0; c < cols.count; c++) if (carry[c] > 0) carry[c]--;

    if (isHeader) return;

    const fmap   = text(own[cols.fmap]);
    const action = text(own[cols.action]);
    if (!fmap && !action) return; // empty spacer row

    // A new Feature # cell starts a feature group; an empty one (e.g. a row
    // inserted below a merged group) keeps the feature from the row above
    let featureInherited = false;
    const featureCell = own[cols.feature];
    if (featureCell) {
      const id = text(featureCell);
      if (id) featureId = id;
      else featureInherited = true;
    }
    // Domain can be split into sub-domains under one merged Feature # (e.g. f24, f26)
    const domain = cols.domain >= 0 ? text(own[cols.domain]) : '';
    if (domain) featureGroup = domain;
    else if (featureCell && !featureInherited) featureGroup = featureId;

    // Business impact: the title of a status lozenge in the Impact cell, else the cell's plain text
    const impactCell = cols.impact >= 0 ? own[cols.impact] : null;
    const statusTitle = impactCell
      ? (impactCell.find('ac\\:parameter[ac\\:name="title"]').text().trim() || impactCell.text().trim())
      : '';

    rows.push({
      featureId,
      featureGroup,
      featureInherited,
      fmap,
      action,
      businessImpact: statusTitle.toLowerCase() || 'unknown',
      fmapCell: own[cols.fmap],
      testIdCell: own[cols.testId],
    });
  });

  return rows;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatFmap(featureId: string, n: number): string {
  return `${featureId}t${String(n).padStart(3, '0')}`;
}

/** Highest t-number used per feature prefix, taken from the fmap IDs themselves */
function maxFmapPerFeature(fmaps: Iterable<string>): Map<string, number> {
  const max = new Map<string, number>();
  for (const fmap of fmaps) {
    const m = FMAP_RE.exec(fmap);
    if (!m) continue;
    max.set(m[1], Math.max(max.get(m[1]) ?? 0, Number(m[2])));
  }
  return max;
}

// ── Table validation ──────────────────────────────────────────────────────────

type Warnings = Map<string, string[]>;

function addWarning(warnings: Warnings, category: string, message: string): void {
  if (!warnings.has(category)) warnings.set(category, []);
  warnings.get(category)!.push(message);
}

function collectWarnings(
  rows: TableRow[],
  fmapToTids: Map<string, Set<string>>,
  warnings: Warnings,
  hasImpactColumn: boolean,
): void {
  const label = (r: TableRow) => `${r.fmap || '(no fmap)'} "${r.action}"`;
  const fmapRows   = new Map<string, number>();
  const actionRows = new Map<string, string[]>();

  for (const r of rows) {
    if (r.featureInherited) {
      addWarning(warnings, 'Empty Feature # cell — assumed same feature as the row above',
        `${label(r)} → ${r.featureId || '(none)'}`);
    }

    if (!r.fmap) continue; // pending auto-numbering, reported separately
    if (!FMAP_STRICT_RE.test(r.fmap)) {
      addWarning(warnings, 'Invalid fmap format (expected fNNtNNN)', label(r));
    }
    if (!FMAP_RE.test(r.fmap)) continue;

    fmapRows.set(r.fmap, (fmapRows.get(r.fmap) ?? 0) + 1);

    const prefix = FMAP_RE.exec(r.fmap)![1];
    if (r.featureId && prefix !== r.featureId) {
      addWarning(warnings, 'fmap prefix does not match its Feature #',
        `${label(r)} is under ${r.featureId}`);
    }

    if (!r.action) {
      addWarning(warnings, 'Placeholder rows (fmap without action — excluded from coverage)', r.fmap);
      continue;
    }

    if (r.businessImpact === 'unknown' && hasImpactColumn) {
      addWarning(warnings, 'Missing business impact (empty Impact cell)', label(r));
    }

    const actionKey = `${r.featureId}|${r.action.replace(/\s+/g, ' ').toLowerCase()}`;
    if (!actionRows.has(actionKey)) actionRows.set(actionKey, []);
    actionRows.get(actionKey)!.push(r.fmap);
  }

  for (const [fmap, count] of fmapRows) {
    if (count > 1) addWarning(warnings, 'Duplicate fmap IDs', `${fmap} appears in ${count} rows`);
  }

  for (const fmaps of actionRows.values()) {
    if (fmaps.length < 2) continue;
    const action = rows.find(r => r.fmap === fmaps[0])!.action;
    addWarning(warnings, 'Duplicate actions within a feature', `"${action}" — ${fmaps.join(', ')}`);
  }

  for (const [fmap, tids] of fmapToTids) {
    if (!fmapRows.has(fmap)) {
      addWarning(warnings, '@fmap tags in tests with no row in the table',
        `${fmap} (tid ${[...tids].sort().join(', ')})`);
    }
  }
}

// ── Page HTML manipulation (cheerio, storage format) ──────────────────────────

interface RowUpdate {
  fmap: string;
  oldValue: string;
  newValue: string;
}

interface FmapAssignment {
  fmap: string;
  featureGroup: string;
  action: string;
}

interface SyncResult {
  updatedBody: string;
  rows: TableRow[];
  changes: RowUpdate[];
  assignments: FmapAssignment[];
  /** featureId → next free fmap */
  nextFmap: Map<string, string>;
  warnings: Warnings;
}

function setCellText($: cheerio.CheerioAPI, cell: Cell, value: string): void {
  const existingP = cell.find('p');
  if (existingP.length) {
    existingP.first().text(value);
  } else {
    cell.empty().append($('<p>').text(value));
  }
}

/**
 * Assigns fmap IDs to new rows (Action filled in, fmap left blank), then
 * syncs the testId column from the test tags.
 */
function syncFeatureTable(
  storageValue: string,
  fmapToTids: Map<string, Set<string>>,
): SyncResult {
  const $ = cheerio.load(storageValue, { xmlMode: true });
  const rows = parseFeatureTable($);
  const hasImpactColumn = resolveColumns($, findFeatureTable($)).impact >= 0;
  const warnings: Warnings = new Map();
  const changes: RowUpdate[] = [];
  const assignments: FmapAssignment[] = [];

  // 1. Auto-number new rows, continuing from the highest ID in each feature.
  // IDs already used by @fmap tags count too, even without a table row, so a
  // new row never takes over a test's ID.
  const maxPerFeature = maxFmapPerFeature([...rows.map(r => r.fmap), ...fmapToTids.keys()]);
  for (const r of rows) {
    if (r.fmap || !r.action) continue;

    if (!FEATURE_RE.test(r.featureId)) {
      addWarning(warnings, 'Cannot auto-number — row has no valid Feature #',
        `"${r.action}" (Feature # "${r.featureId}")`);
      continue;
    }
    if (!r.fmapCell) {
      addWarning(warnings, 'Cannot auto-number — fmap cell is merged with the row above', `"${r.action}"`);
      continue;
    }

    const next = (maxPerFeature.get(r.featureId) ?? 0) + 1;
    maxPerFeature.set(r.featureId, next);
    r.fmap = formatFmap(r.featureId, next);
    setCellText($, r.fmapCell, r.fmap);
    assignments.push({ fmap: r.fmap, featureGroup: r.featureGroup, action: r.action });
  }

  // 2. Sync testId column
  for (const r of rows) {
    if (!FMAP_RE.test(r.fmap) || !r.testIdCell) continue;

    const tids = fmapToTids.get(r.fmap);
    const newValue = tids ? [...tids].sort().join(', ') : '';
    const oldValue = r.testIdCell.text().trim();
    if (oldValue === newValue) continue;

    setCellText($, r.testIdCell, newValue);
    changes.push({ fmap: r.fmap, oldValue, newValue });
  }

  collectWarnings(rows, fmapToTids, warnings, hasImpactColumn);

  const nextFmap = new Map<string, string>();
  for (const { featureId } of rows) {
    if (FEATURE_RE.test(featureId) && !nextFmap.has(featureId)) {
      nextFmap.set(featureId, formatFmap(featureId, (maxPerFeature.get(featureId) ?? 0) + 1));
    }
  }

  return { updatedBody: $.xml(), rows, changes, assignments, nextFmap, warnings };
}

// ── Coverage summary ──────────────────────────────────────────────────────

interface FmapRow {
  fmap: string;
  featureId: string;
  featureGroup: string;
  businessImpact: string;
  covered: boolean;
}

function toCoverageRows(rows: TableRow[], fmapToTids: Map<string, Set<string>>): FmapRow[] {
  return rows
    .filter(r => FMAP_RE.test(r.fmap) && r.action) // placeholders are not features
    .map(r => ({
      fmap: r.fmap,
      featureId: r.featureId,
      featureGroup: r.featureGroup,
      businessImpact: r.businessImpact,
      covered: fmapToTids.has(r.fmap),
    }));
}

// ── Coverage aggregation (shared by console + HTML renderers) ─────────────

interface CoverageCell { total: number; covered: number }
interface CoverageGroup { featureId: string; name: string; impacts: Map<string, CoverageCell> }

interface CoverageData {
  groups: CoverageGroup[];
  totals: Map<string, CoverageCell>;
  sortedImpacts: string[];
}

function pct(covered: number, total: number): number {
  return total > 0 ? Math.round((covered / total) * 100) : 0;
}

function aggregateCoverage(rows: FmapRow[]): CoverageData {
  const impactOrder = ['critical', 'high', 'medium', 'low'];

  const groupMap = new Map<string, { featureId: string; impacts: Map<string, CoverageCell> }>();
  const totals = new Map<string, CoverageCell>();

  for (const row of rows) {
    if (!groupMap.has(row.featureGroup)) {
      groupMap.set(row.featureGroup, { featureId: row.featureId, impacts: new Map() });
    }
    const fg = groupMap.get(row.featureGroup)!;
    if (!fg.impacts.has(row.businessImpact)) fg.impacts.set(row.businessImpact, { total: 0, covered: 0 });
    const cell = fg.impacts.get(row.businessImpact)!;
    cell.total++;
    if (row.covered) cell.covered++;

    if (!totals.has(row.businessImpact)) totals.set(row.businessImpact, { total: 0, covered: 0 });
    const t = totals.get(row.businessImpact)!;
    t.total++;
    if (row.covered) t.covered++;
  }

  const groups = [...groupMap.entries()]
    .sort((a, b) => a[1].featureId.localeCompare(b[1].featureId))
    .map(([name, g]) => ({ featureId: g.featureId, name, impacts: g.impacts }));

  const allImpacts = [...new Set(rows.map(r => r.businessImpact))];
  const sortedImpacts = impactOrder.filter(i => allImpacts.includes(i));
  for (const i of allImpacts) {
    if (!sortedImpacts.includes(i)) sortedImpacts.push(i);
  }

  return { groups, totals, sortedImpacts };
}

function fgTotals(group: CoverageGroup, impacts: string[]): CoverageCell {
  let total = 0, covered = 0;
  for (const i of impacts) {
    const c = group.impacts.get(i);
    if (c) { total += c.total; covered += c.covered; }
  }
  return { total, covered };
}

function grandTotals(totals: Map<string, CoverageCell>, impacts: string[]): CoverageCell {
  let total = 0, covered = 0;
  for (const i of impacts) {
    const c = totals.get(i);
    if (c) { total += c.total; covered += c.covered; }
  }
  return { total, covered };
}

// ── Console renderer ─────────────────────────────────────────────────────

function printCoverageSummary(rows: FmapRow[], nextFmap: Map<string, string>): void {
  const { groups, totals, sortedImpacts } = aggregateCoverage(rows);

  const idW   = Math.max(...groups.map(g => g.featureId.length), 'f#'.length);
  const fgW   = Math.max(...groups.map(g => g.name.length), 'Feature Group'.length);
  const colW  = 12;
  const nextW = Math.max(...[...nextFmap.values()].map(v => v.length), 'Next fmap'.length);

  const fmtCell = (c: CoverageCell | undefined) => {
    if (!c || c.total === 0) return ''.padStart(colW);
    return `${c.covered}/${c.total} (${pct(c.covered, c.total)}%)`.padStart(colW);
  };

  const separator =
    `  ${'─'.repeat(idW)}  ${'─'.repeat(fgW)}` +
    sortedImpacts.map(() => `  ${'─'.repeat(colW)}`).join('') +
    `  ${'─'.repeat(colW)}  ${'─'.repeat(nextW)}`;

  console.log(`Coverage Summary\n`);
  console.log(
    `  ${'f#'.padEnd(idW)}  ${'Feature Group'.padEnd(fgW)}` +
    sortedImpacts.map(i => `  ${i.padStart(colW)}`).join('') +
    `  ${'TOTAL'.padStart(colW)}  ${'Next fmap'.padEnd(nextW)}`,
  );
  console.log(separator);

  for (const group of groups) {
    const ft = fgTotals(group, sortedImpacts);
    console.log(
      `  ${group.featureId.padEnd(idW)}  ${group.name.padEnd(fgW)}` +
      sortedImpacts.map(i => `  ${fmtCell(group.impacts.get(i))}`).join('') +
      `  ${fmtCell(ft)}  ${nextFmap.get(group.featureId) ?? ''}`,
    );
  }

  console.log(separator);

  const gt = grandTotals(totals, sortedImpacts);
  console.log(
    `  ${''.padEnd(idW)}  ${'TOTAL'.padEnd(fgW)}` +
    sortedImpacts.map(i => `  ${fmtCell(totals.get(i))}`).join('') +
    `  ${fmtCell(gt)}`,
  );
  console.log();
}

// ── Confluence storage-format renderer ────────────────────────────────────

function buildSummaryStorageHtml(rows: FmapRow[], nextFmap: Map<string, string>): string {
  const { groups, totals, sortedImpacts } = aggregateCoverage(rows);

  const impactColors: Record<string, string> = {
    critical: 'Purple', high: 'Red', medium: 'Yellow', low: 'Grey',
  };

  const statusMacro = (label: string, colour: string) =>
    `<ac:structured-macro ac:name="status" ac:schema-version="1">` +
    `<ac:parameter ac:name="colour">${colour}</ac:parameter>` +
    `<ac:parameter ac:name="title">${label}</ac:parameter>` +
    `</ac:structured-macro>`;

  const fmtCell = (c: CoverageCell | undefined, bold = false) => {
    if (!c || c.total === 0) return '<p></p>';
    const text = `${c.covered}/${c.total} (${pct(c.covered, c.total)}%)`;
    return bold ? `<p><strong>${text}</strong></p>` : `<p>${text}</p>`;
  };

  let html = `<table><tbody>`;

  // Header
  html += `<tr><th><p><strong>f#</strong></p></th>`;
  html += `<th><p><strong>Feature / Domain</strong></p></th>`;
  html += sortedImpacts.map(i => `<th><p>${statusMacro(i, impactColors[i] || 'Grey')}</p></th>`).join('');
  html += `<th><p><strong>TOTAL</strong></p></th>`;
  html += `<th><p><strong>Next fmap</strong></p></th></tr>`;

  // Data rows
  for (const group of groups) {
    const ft = fgTotals(group, sortedImpacts);
    html += `<tr><td><p>${escapeXml(group.featureId)}</p></td><td><p>${escapeXml(group.name)}</p></td>`;
    html += sortedImpacts.map(i => `<td>${fmtCell(group.impacts.get(i))}</td>`).join('');
    html += `<td>${fmtCell(ft, true)}</td>`;
    html += `<td><p><code>${nextFmap.get(group.featureId) ?? ''}</code></p></td></tr>`;
  }

  // Totals row
  const gt = grandTotals(totals, sortedImpacts);
  html += `<tr><td><p></p></td><td><p><strong>TOTAL</strong></p></td>`;
  html += sortedImpacts.map(i => `<td>${fmtCell(totals.get(i), true)}</td>`).join('');
  html += `<td>${fmtCell(gt, true)}</td><td><p></p></td></tr>`;

  html += `</tbody></table>`;
  return html;
}

function insertSummaryIntoPage(storageValue: string, summaryHtml: string): string {
  const $ = cheerio.load(storageValue, { xmlMode: true });

  const headingTag = `<h2>${SUMMARY_HEADING}</h2>`;

  // Check if the summary section already exists
  const existingHeading = $('h2').filter((_i, el) => $(el).text().trim() === SUMMARY_HEADING);

  if (existingHeading.length) {
    // Replace: remove everything from this heading to the next heading (or end)
    const heading = existingHeading.first();
    // Remove all siblings after the heading until the next h1/h2 or end
    let next = heading.next();
    while (next.length && !next.is('h1, h2')) {
      const toRemove = next;
      next = next.next();
      toRemove.remove();
    }
    // Insert the new table after the heading
    heading.after(summaryHtml);
  } else {
    // Append at the end
    $.root().append(headingTag + summaryHtml);
  }

  return $.xml();
}

// ── Display helpers ───────────────────────────────────────────────────────────

function printChanges(changes: RowUpdate[]): void {
  const fmapW = Math.max(...changes.map(c => c.fmap.length), 'fmap'.length);
  const oldW  = Math.max(...changes.map(c => (c.oldValue || '(empty)').length), 'old'.length);

  console.log(`  ${'fmap'.padEnd(fmapW)}  ${'old'.padEnd(oldW)}  new`);
  console.log(`  ${'─'.repeat(fmapW)}  ${'─'.repeat(oldW)}  ${'─'.repeat(40)}`);

  for (const { fmap, oldValue, newValue } of changes) {
    console.log(
      `  ${fmap.padEnd(fmapW)}  ${(oldValue || '(empty)').padEnd(oldW)}  ${newValue || '(empty)'}`,
    );
  }
}

function printAssignments(assignments: FmapAssignment[]): void {
  const fmapW = Math.max(...assignments.map(a => a.fmap.length), 'fmap'.length);
  const fgW   = Math.max(...assignments.map(a => a.featureGroup.length), 'Feature Group'.length);

  console.log(`  ${'fmap'.padEnd(fmapW)}  ${'Feature Group'.padEnd(fgW)}  Action`);
  console.log(`  ${'─'.repeat(fmapW)}  ${'─'.repeat(fgW)}  ${'─'.repeat(40)}`);

  for (const { fmap, featureGroup, action } of assignments) {
    console.log(`  ${fmap.padEnd(fmapW)}  ${featureGroup.padEnd(fgW)}  ${action}`);
  }
}

function printWarnings(warnings: Warnings): void {
  if (warnings.size === 0) {
    console.log('Table checks passed — no warnings.\n');
    return;
  }
  const total = [...warnings.values()].reduce((n, list) => n + list.length, 0);
  console.log(`⚠️  ${total} table warning(s):\n`);
  for (const [category, messages] of warnings) {
    console.log(`  ${category} (${messages.length}):`);
    for (const m of messages) console.log(`    - ${m}`);
    console.log();
  }
}

function verifyPage(
  storageValue: string,
  fmapToTids: Map<string, Set<string>>,
): boolean {
  const { changes, assignments } = syncFeatureTable(storageValue, fmapToTids);
  if (changes.length === 0 && assignments.length === 0) {
    console.log('  Verification passed — all values match.\n');
    return true;
  }
  if (assignments.length > 0) {
    console.error(`  Verification FAILED — ${assignments.length} row(s) still have no fmap:\n`);
    printAssignments(assignments);
  }
  if (changes.length > 0) {
    console.error(`  Verification FAILED — ${changes.length} row(s) still differ:\n`);
    printChanges(changes);
  }
  return false;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args   = process.argv.slice(2);
  const doAuth = args.includes('--auth');
  const dryRun = args.includes('--dry-run');

  // ── Auth-only mode ──────────────────────────────────────────────────────
  if (doAuth) {
    await runOAuthFlow();
    return;
  }

  // ── Sync mode ───────────────────────────────────────────────────────────
  const testsDir = path.join(__dirname, '..', 'tests');
  if (!fs.existsSync(testsDir)) {
    console.error(`Tests directory not found: ${testsDir}`);
    process.exit(1);
  }

  // 1. Build fmap → tid mapping
  console.log('Scanning test files for @fmap and @tid tags...');
  const fmapToTids = buildFmapToTids(testsDir);
  console.log(`  Found ${fmapToTids.size} fmap entries.\n`);

  // 2. Fetch the page
  console.log('Fetching Confluence page...');
  const apiBase = await getApiBase();
  const accessToken = await getValidAccessToken();
  const page = await getPage(apiBase, accessToken);
  console.log(`  Page "${page.title}" — version ${page.version.number}\n`);

  // 3. Auto-number new rows, sync testId column, validate the table
  const {
    updatedBody: bodyWithTids, rows, changes, assignments, nextFmap, warnings,
  } = syncFeatureTable(page.body.storage.value, fmapToTids);

  // 4. Coverage summary
  const coverageRows = toCoverageRows(rows, fmapToTids);
  printCoverageSummary(coverageRows, nextFmap);
  printWarnings(warnings);

  const summaryHtml = buildSummaryStorageHtml(coverageRows, nextFmap);
  const updatedBody = insertSummaryIntoPage(bodyWithTids, summaryHtml);

  const bodyChanged = updatedBody !== page.body.storage.value;

  if (changes.length === 0 && assignments.length === 0 && !bodyChanged) {
    console.log('No changes needed — page is already up to date.');
    return;
  }

  if (assignments.length > 0) {
    console.log(`${assignments.length} new row(s) to number:\n`);
    printAssignments(assignments);
    console.log();
  }

  if (changes.length > 0) {
    console.log(`${changes.length} row(s) to update:\n`);
    printChanges(changes);
    console.log();
  } else {
    console.log('testId column is up to date.');
  }

  if (bodyChanged && changes.length === 0 && assignments.length === 0) {
    console.log('Coverage summary table will be updated.\n');
  }

  if (dryRun) {
    console.log('Dry run — no changes applied.');
    return;
  }

  // 5. Update the page
  console.log('Updating Confluence page...');
  const updated = await savePage(apiBase, accessToken, page, updatedBody);
  console.log(`  Updated to version ${updated.version.number}.\n`);

  // 6. Verify
  console.log('Verifying...');
  const verifyPage2 = await getPage(apiBase, accessToken);
  if (!verifyPage(verifyPage2.body.storage.value, fmapToTids)) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
