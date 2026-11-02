# Feature map ↔ Confluence sync

`src/scripts/sync-fmap-confluence.ts` keeps a **feature-map table** on a Confluence page in sync with the
`@fmap` / `@tid` tags of the tests. It is optional: the tags are validated by `npm run tests:validation`
whether or not you use Confluence.

## What it does

| Step | Result on the page |
|---|---|
| Scans every `*.spec.ts` (except `src/tests/unit/`) for `@fmap` and `@tid` tags | — |
| Fills the **testId** column of each row with the `@tid` of every test tagged with that row's `@fmap` | `f01t001 → 0001, 0007` |
| **Numbers new rows**: a row with *Action* filled in and *fmap* left blank gets the next free ID of its feature | blank → `f01t004` |
| Writes / refreshes an **E2E Test Coverage Summary** section (coverage per feature × business impact + the next free fmap per feature) | table at the end of the page |
| Prints warnings (nothing is written for them) | duplicate fmaps or actions, placeholder rows, fmap prefix ≠ Feature #, `@fmap` tags with no row… |

After writing, the script reads the page back and verifies every value; it exits 1 if anything differs.

## The feature map

The feature map is the list of things the product does, one row per user action, each with a permanent ID
(`fmap`) and a business impact. Tests reference it with `@fmap:{id}` tags, which gives you coverage per feature
and per business impact — and tells reviewers what a test is for.

**fmap ID format**: `fNNtNNN` — feature number + action number, e.g. `f01t002` = feature `f01`, action `002`.
IDs are permanent: never renumber or reuse them (rows can be reordered freely; the numbers may then look out
of order — that is fine). The template's examples use `f01` (Example / TodoMVC) and `f02` (Authentication).

## Expected table format

The script finds the **first table with a header cell containing `fmap`** (`CONFLUENCE_FMAP_TABLE_MARKER`) and
maps columns by **header text**, not by position (case-insensitive "contains"):

| Feature # | fmap # | Feature / Domain | Action | Business Impact | testId # |
|---|---|---|---|---|---|
| f01 | f01t001 | Example | Add todos | `CRITICAL` (status lozenge) | 0001 |
| *(merged)* | f01t002 | *(merged)* | Empty todo list | `LOW` | 0004 |
| *(merged)* | *(blank → numbered)* | *(merged)* | Delete todos | `MEDIUM` | |
| f02 | f02t001 | Authentication | Login using credentials | `CRITICAL` | 0002 |

| Column | Header must contain (default) | Env var | Required | Notes |
|---|---|---|---|---|
| Feature # | `feature #` | `CONFLUENCE_COL_FEATURE` | yes | `fNN`. Merge it over the feature's rows (rowspan) or leave it empty below the first row — an empty cell inherits the feature above (reported as a warning) |
| fmap | `fmap` | `CONFLUENCE_COL_FMAP` | yes | `fNNtNNN`, or blank to get one assigned |
| Domain | `domain` | `CONFLUENCE_COL_DOMAIN` | no | Feature group name shown in the summary; a feature can be split into sub-domains. Without it the Feature # is used |
| Action | `action` | `CONFLUENCE_COL_ACTION` | yes | A row with an fmap but no action is a *placeholder*: excluded from coverage |
| Business Impact | `impact` | `CONFLUENCE_COL_IMPACT` | no | Title of a Confluence **status lozenge** (preferred) or plain text: `critical`, `high`, `medium`, `low`. Without the column every row counts as `unknown` |
| testId | `testid` | `CONFLUENCE_COL_TESTID` | yes | Written by the script — do not edit by hand |

Merged cells (`rowspan` / `colspan`) are resolved, so rows with fewer physical cells map to the right columns.
Other columns and other content on the page are left untouched. The summary section is everything under the
`<h2>` titled `CONFLUENCE_SUMMARY_HEADING` (default *E2E Test Coverage Summary*) up to the next `h1`/`h2`; it
is appended at the end of the page the first time.

## One-time setup

### 1. Create an OAuth 2.0 (3LO) app

Many Atlassian organizations block API-token (Basic) authentication for REST calls, so the script uses
OAuth 2.0 authorization code grant (3LO) and the Confluence **v2** API (`/wiki/api/v2/pages/{id}`). The v1 API
rejects granular scopes, which is why v2 is used.

1. Go to <https://developer.atlassian.com/console/myapps/> → **Create** → **OAuth 2.0 integration**.
2. **Permissions** → **Confluence API** → **Add**, then **Configure** and add these scopes:
   - Granular: `read:page:confluence`, `write:page:confluence`
   - Classic: `read:confluence-content.all`, `write:confluence-content`, `read:confluence-space.summary`
   (`offline_access` — the refresh token — is requested by the script; it needs no configuration.)
3. **Authorization** → **OAuth 2.0 (3LO)** → callback URL: `http://localhost:53917/callback`
   (or the port you set in `CONFLUENCE_OAUTH_PORT`).
4. **Settings** → copy the **Client ID** and **Secret**.
5. If the app is not distributed, only its owner can authorize it — that is fine for a personal sync tool.
   For a shared/CI identity, create the app with a service account.

### 2. Configure the environment

Add to `.env.secret` (gitignored — see the *Confluence feature-map sync* section of `.env.example`):

```bash
ATLASSIAN_CLIENT_ID="..."
ATLASSIAN_CLIENT_SECRET="..."
CONFLUENCE_SITE="yourorg.atlassian.net"      # or CONFLUENCE_CLOUD_ID="<uuid>"
CONFLUENCE_FMAP_PAGE_ID="1234567890"          # .../wiki/spaces/KEY/pages/1234567890/Feature+Map
```

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `ATLASSIAN_CLIENT_ID` / `ATLASSIAN_CLIENT_SECRET` | yes | — | OAuth app credentials |
| `CONFLUENCE_FMAP_PAGE_ID` | yes | — | Page holding the feature-map table |
| `CONFLUENCE_SITE` | one of | — | Site host; the cloud ID is looked up via `https://<site>/_edge/tenant_info` |
| `CONFLUENCE_CLOUD_ID` | one of | — | Cloud ID (skips the lookup) |
| `CONFLUENCE_OAUTH_PORT` | no | `53917` | Port of the local OAuth callback — must match the app's callback URL |
| `CONFLUENCE_TOKEN_FILE` | no | `.confluence-oauth.json` | Token store (relative to the repo root; gitignored) |
| `CONFLUENCE_FMAP_TABLE_MARKER` | no | `fmap` | Header text identifying the table |
| `CONFLUENCE_COL_*` | no | see the table above | Header text of each column |
| `CONFLUENCE_SUMMARY_HEADING` | no | `E2E Test Coverage Summary` | Heading of the summary section |

Shell variables work too; `.env.secret` overrides `.env`, as for the tests.

### 3. Authorize

```bash
npx ts-node src/scripts/sync-fmap-confluence.ts --auth
```

A browser opens on Atlassian's consent page (the URL is also printed). After you accept, the tokens are saved
to `.confluence-oauth.json`. The access token is refreshed automatically; run `--auth` again only if the
refresh token is revoked or expires.

## Usage

```bash
npm run tests:confluence:dryrun   # preview: coverage summary, warnings, rows to number/update — writes nothing
npm run tests:confluence          # apply, then read the page back and verify
```

Typical workflow when adding a test:

1. Find the feature's row on the page; if the action is missing, add a row with *Action* (and impact) filled
   in and *fmap* blank, then run the sync — it assigns the next ID (also shown in the summary's *Next fmap*).
2. Tag the test with `@fmap:<id>` and run `npm run tests:validation` (assigns its `@tid`).
3. After the change is merged, run `npm run tests:confluence` to update the testId column and the coverage.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Missing ATLASSIAN_CLIENT_ID or ATLASSIAN_CLIENT_SECRET` | Set them in `.env.secret` or the shell |
| `Not authenticated. Run with --auth first.` | Run `--auth` |
| `Token refresh failed` | Refresh token revoked/expired — run `--auth` again |
| `401` on read/update | Missing scopes (granular `read:page:confluence` / `write:page:confluence`), wrong cloud ID, or your user cannot view/edit the page |
| `Feature mapping table not found` | No `<th>` contains `CONFLUENCE_FMAP_TABLE_MARKER` — make the first row of the table a header row |
| `no column header containing "..."` | Rename the header or set the matching `CONFLUENCE_COL_*` |
| `@fmap tags in tests with no row in the table` | Add the row to the page, or fix the tag |
| `Version conflict` / `409` | Someone edited the page meanwhile — run the sync again |
