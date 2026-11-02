# Pipeline Analysis

Analyzes Playwright E2E pipeline results from GitLab and posts reports to Slack (or prints them with `--dry-run`).

Three scripts, three shared modules:

| File | Purpose |
|---|---|
| `analyze_failures.py` | Compares the latest scheduled pipeline of two environments (default QA vs STG) — what fails where |
| `analyze_single.py` | Analyzes one pipeline, including every retried job run (persistent vs intermittent failures) |
| `analyze_trends.py` | Weekly/monthly trend analysis for one environment — persistent vs flaky failures |
| `gitlab_api.py` | GitLab auth, pipeline jobs, environment detection |
| `report_parser.py` | Downloads and parses Playwright HTML reports |
| `slack_utils.py` | Slack formatting, posting, Ollama AI integration |

## How it reads results

- **Failures** come from the Playwright HTML report (`playwright-report/index.html`), which embeds every test,
  its tags, steps and errors. The nightly/trend scripts read the merged report of the `publish-report` job
  (`ARTIFACT_JOB_NAME`); `analyze_single` reads each test job's own report, one per retry.
- **Test jobs** are the jobs in stages starting with `test-` (`test-critical-high`, `test-medium-low`,
  `test-release`, `test-visual`). Job names follow `{feature}-ch | {feature}-ml | {feature}-release |
  {feature}-visual`, and a failure is attributed to a job from its `@fg:` and `@level:` / `@release` /
  `@type:visual` tags.
- **Environment of a pipeline**: its `ENV` variable (schedule variables in local mode, pipeline variables in
  CI), falling back to the `ENV: <value>` line the test jobs print in their log. Each nightly schedule must
  therefore set `ENV`.

## Setup

```bash
pip install -r src/scripts/pipeline_analysis/requirements.txt
```

Authentication (one of):
- **CI mode**: inside GitLab CI, `CI_JOB_TOKEN`, `CI_API_V4_URL` and `CI_PROJECT_ID` are used automatically.
  CI mode cannot list pipeline schedules, so pipelines are found with `GET /pipelines?source=schedule`.
- **Local mode**: set `GITLAB_API_TOKEN` (or `GITLAB_TOKEN`, a token with `read_api` scope) and
  `GITLAB_PROJECT`; set `GITLAB_API_URL` for a self-managed GitLab.

## Usage

Run from `src/scripts/`:

```bash
cd src/scripts
export GITLAB_PROJECT="your-group/your-e2e-repo"   # TODO(template)
export GITLAB_API_TOKEN="glpat-..."

# Nightly comparison of two environments (default QA vs STG)
python -m pipeline_analysis.analyze_failures --dry-run
python -m pipeline_analysis.analyze_failures --envs STG,PROD --dry-run
python -m pipeline_analysis.analyze_failures              # posts to Slack

# One pipeline, including retried jobs (ID or URL)
python -m pipeline_analysis.analyze_single 123456789
python -m pipeline_analysis.analyze_single https://gitlab.example.com/group/project/-/pipelines/123456789 --slack

# Weekly / monthly trends for one environment
python -m pipeline_analysis.analyze_trends --week -env QA --dry-run
python -m pipeline_analysis.analyze_trends --month -env STG --dry-run

# With AI analysis (requires a local Ollama)
python -m pipeline_analysis.analyze_failures --ai --dry-run
python -m pipeline_analysis.analyze_trends --week -env STG --ai --dry-run
```

### Flags

| Flag | Script | Description |
|---|---|---|
| `--dry-run` | all | Print the Slack message to stdout instead of posting it |
| `--no-debug` | all | Suppress debug output during pipeline resolution |
| `--ai` | all | Use a local Ollama for AI-powered root-cause analysis |
| `--envs A,B` | failures | The two environments to compare (default `$COMPARE_ENVS` or `QA,STG`) |
| `pipeline` | single | Pipeline ID or full pipeline URL (positional, required) |
| `--slack` | single | Post the result to Slack (otherwise it is printed only) |
| `--week` / `--month` | trends | Time range (mutually exclusive, required) |
| `-env QA` / `-env STG` / `-env PROD` | trends | Environment to analyze (required, case-insensitive) |

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `SLACK_WEBHOOK_URL` | unless `--dry-run` | Slack incoming webhook URL (bound to a channel when created) |
| `SLACK_CHANNEL` | no | Channel override — only honoured by legacy webhooks |
| `GITLAB_API_TOKEN` / `GITLAB_TOKEN` | local mode | GitLab token with `read_api` scope |
| `GITLAB_PROJECT` | local mode | Project path (`group/project`) or numeric ID |
| `GITLAB_API_URL` | no | GitLab API base URL (default `https://gitlab.com/api/v4`) |
| `COMPARE_ENVS` | no | Environments compared by `analyze_failures` (default `QA,STG`) |
| `PIPELINE_REF` | no | Only consider pipelines of this git ref |
| `ARTIFACT_JOB_NAME` | no | Job holding the merged HTML report (default `publish-report`) |
| `ARTIFACT_PATH_IN_ZIP` | no | Report path inside the job artifacts (default `playwright-report/index.html`) |
| `DEFAULT_ENV` | no | ENV assumed when a pipeline's ENV cannot be detected (default `QA`) |
| `TEST_STAGE_PREFIX` | no | Prefix of the test stages (default `test-`) |
| `OLLAMA_URL` | no | Ollama endpoint (default `http://localhost:11434`) |
| `OLLAMA_MODEL` | no | Ollama model name (default `gemma4`) |

In CI, the `analyze-nightly-failures` job in `.gitlab-ci.yml` runs `analyze_failures` after the last nightly
schedule; define `SLACK_WEBHOOK_URL` as a masked CI/CD variable.

## Sample output

### analyze_failures (nightly QA vs STG)

```
Nightly Playwright Report — 2026-09-22

QA pipeline: #1234567890  |  STG pipeline: #1234567999

QA failures: 1
  test-critical-high: 1
    • example-ch: 1

STG failures: 2
  test-critical-high: 1
    • authentication-ch: 1
  test-visual: 1
    • example-visual: 1

Common: 0
---
🟠 Failing in QA only (1)
1. (e2e/example/todo.spec.ts:31) [tid:0001] Add, complete and clear todos
     Steps:
          • Complete todo "E2E.a3k9.buy milk"
               ◦ Expect "toHaveClass"
     Error: expect(locator).toHaveClass(expected) failed

🟡 Failing in STG only (2)
1. (e2e/authentication/login.spec.ts:28) [tid:0002] Login > Login using credentials
     Error: Test timeout of 90001ms exceeded.
...
```

### analyze_trends (weekly/monthly)

Tests are grouped by `@tid` tag — each tid is one bullet with all its problems nested inside, sorted by most
failures first.

```
Weekly Playwright Trends — STG (2026-09-15 → 2026-09-22)

Pipeline runs: 7 across 7 days (of 6 weekdays in range)

Unique failing tests: 2
Persistent (every run): 1
Flaky (some runs): 1
---
🔴 Persistent Failures — failed in every run (1)
1. [tid:0002] (e2e/authentication/login.spec.ts) — 1 problem, 7 failures
     1.1. (:28) Login using credentials
          Failed in: 7/7 runs
          Error: expect(locator).toBeHidden() failed

🟡 Flaky Tests — failed intermittently (1)
1. [tid:0001] (e2e/example/todo.spec.ts) — 1 problem, 2 failures
     Failed on: 2026-09-17, 2026-09-20
     ...
```

### With --ai

Each test also gets an AI-generated root-cause analysis:

```
1. [tid:0002] (e2e/authentication/login.spec.ts) — 1 problem, 7 failures
     1.1. (:28) Login using credentials
          Failed in: 7/7 runs
          Analysis:
               [Auth issue] — The login button never disappears: the credentials are
               rejected on STG or the post-login redirect changed.
```
