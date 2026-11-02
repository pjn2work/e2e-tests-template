#!/usr/bin/env python3
"""
Analyze Playwright nightly test failure trends over a week or month
for a single environment (e.g. QA or STG).

Identifies persistent failures (every run), flaky tests (intermittent),
and provides execution statistics.

Usage:
  python -m pipeline_analysis.analyze_trends --week -env QA [--dry-run] [--ai]
  python -m pipeline_analysis.analyze_trends --month -env STG [--dry-run] [--ai]

Supports two authentication modes:
  1. CI mode (inside GitLab CI): uses CI_JOB_TOKEN automatically.
  2. Local mode: requires GITLAB_API_TOKEN (or GITLAB_TOKEN) with read_api scope.

Required environment variables:
  SLACK_WEBHOOK_URL  - Slack incoming webhook URL (not required with --dry-run)

CI-only (auto-set by GitLab):
  CI_JOB_TOKEN, CI_API_V4_URL, CI_PROJECT_ID

Local-only:
  GITLAB_API_TOKEN (or GITLAB_TOKEN)  - PAT with read_api scope
  GITLAB_PROJECT                      - project path ("group/project") or numeric ID
  GITLAB_API_URL                      - default https://gitlab.com/api/v4 (self-managed: your host)

See gitlab_api.py and slack_utils.py for every variable.
"""

import sys
import json
import argparse
from collections import defaultdict
from datetime import datetime, date, timezone, timedelta
import requests

from .gitlab_api import (
    GITLAB_API_URL, PROJECT_ID_ENCODED, HEADERS,
    IS_CI, PIPELINE_REF, ARTIFACT_JOB_NAME, DEFAULT_ENV_VALUE,
    print_auth_mode,
    get_env_from_pipeline_variables, get_env_from_job_trace,
    get_pipeline_jobs, get_job_id_by_name, get_failed_test_jobs,
)
from .report_parser import download_html_report, extract_failures
from .slack_utils import (
    SLACK_WEBHOOK_URL,
    test_label, flush_section, post_to_slack,
    check_ollama_available, call_ollama,
)

# ---------------------------------------------------------------------------
# CLI args
# ---------------------------------------------------------------------------
_parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
_mode = _parser.add_mutually_exclusive_group(required=True)
_mode.add_argument("--week", "--w", action="store_true", help="analyze the last 7 days")
_mode.add_argument("--month", "--m", action="store_true", help="analyze the last 30 days")
# TODO(template): keep in sync with the `Environments` enum in src/pom/constants.ts
_parser.add_argument("-env", "-e", required=True, type=str.upper, choices=["QA", "STG", "PROD"],
                     help="environment to analyze (case-insensitive)")
_parser.add_argument("--dry-run", "--dryrun", action="store_true",
                     help="print the Slack message instead of posting it")
_parser.add_argument("--no-debug", action="store_true", help="suppress debug info")
_parser.add_argument("--ai", action="store_true",
                     help="use local Ollama to produce an AI summary of trends")
_args = _parser.parse_args()

MODE = "week" if _args.week else "month"
ENV = _args.env.upper()
DRY_RUN = _args.dry_run
DEBUG = not _args.no_debug
AI_MODE = _args.ai

print_auth_mode(DEBUG)


# ---------------------------------------------------------------------------
# Pipeline discovery for time range
# ---------------------------------------------------------------------------
def _list_scheduled_pipelines(since: datetime, until: datetime) -> list[dict]:
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipelines"
    params = {
        "source": "schedule",
        "status": "success",
        "order_by": "id",
        "sort": "desc",
        "per_page": 100,
        "updated_after": since.isoformat(),
        "updated_before": until.isoformat(),
    }
    if PIPELINE_REF:
        params["ref"] = PIPELINE_REF

    all_pipelines = []
    page = 1
    while True:
        params["page"] = page
        resp = requests.get(url, headers=HEADERS, params=params, timeout=30)
        resp.raise_for_status()
        batch = resp.json()
        if not batch:
            break
        all_pipelines.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return all_pipelines


def _get_schedule_env_map() -> list[dict]:
    schedules_url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipeline_schedules"
    resp = requests.get(schedules_url, headers=HEADERS, params={"per_page": 100}, timeout=30)
    resp.raise_for_status()

    result = []
    for schedule in resp.json():
        if not schedule.get("active"):
            continue
        if PIPELINE_REF and schedule.get("ref") not in (PIPELINE_REF, f"refs/heads/{PIPELINE_REF}"):
            continue
        detail_resp = requests.get(f"{schedules_url}/{schedule['id']}", headers=HEADERS, timeout=30)
        if detail_resp.status_code != 200:
            continue
        detail = detail_resp.json()
        variables = {v["key"]: v["value"] for v in detail.get("variables", [])}
        env = variables.get("ENV", DEFAULT_ENV_VALUE).upper()
        cron = schedule.get("cron", "")
        cron_parts = cron.split()
        cron_minute = int(cron_parts[0]) if cron_parts and cron_parts[0].isdigit() else 0
        result.append({
            "id": schedule["id"],
            "env": env,
            "cron_minute": cron_minute,
            "description": schedule.get("description", ""),
        })
    return result


def _match_pipeline_to_schedule(pipeline: dict, schedules: list[dict]) -> str:
    created_at = pipeline.get("created_at", "")
    try:
        p_minute = int(created_at[14:16])
    except (ValueError, IndexError):
        return DEFAULT_ENV_VALUE

    def minutes_after_trigger(cron_minute: int) -> int:
        diff = p_minute - cron_minute
        return diff if diff >= 0 else diff + 60

    best = min(schedules, key=lambda s: minutes_after_trigger(s["cron_minute"]))
    return best["env"]


def _find_pipelines_local(env: str, since: datetime, until: datetime) -> list[dict]:
    schedules = _get_schedule_env_map()
    if not schedules:
        print("ERROR: no active pipeline schedules found", file=sys.stderr)
        return []
    if DEBUG:
        for s in schedules:
            print(f"DEBUG: schedule {s['id']} ({s['description']!r}) "
                  f"ENV={s['env']!r} cron_minute={s['cron_minute']}", file=sys.stderr)

    all_pipelines = _list_scheduled_pipelines(since, until)
    if DEBUG:
        print(f"DEBUG: found {len(all_pipelines)} scheduled pipelines in range, "
              f"filtering for ENV={env}…", file=sys.stderr)

    matching = []
    for pipeline in all_pipelines:
        pipeline_env = _match_pipeline_to_schedule(pipeline, schedules)
        if DEBUG:
            print(f"  pipeline {pipeline['id']} created={pipeline.get('created_at', '?')} "
                  f"→ ENV={pipeline_env!r}", file=sys.stderr)
        if pipeline_env == env:
            matching.append(pipeline)

    matching.reverse()
    return matching


def _find_pipelines_ci(env: str, since: datetime, until: datetime) -> list[dict]:
    all_pipelines = _list_scheduled_pipelines(since, until)
    if DEBUG:
        print(f"DEBUG: found {len(all_pipelines)} scheduled pipelines in range, "
              f"filtering for ENV={env}…", file=sys.stderr)

    matching = []
    for i, pipeline in enumerate(all_pipelines):
        if DEBUG:
            print(f"  [{i + 1}/{len(all_pipelines)}] checking pipeline {pipeline['id']}…",
                  file=sys.stderr, end="")
        pipeline_env = (get_env_from_pipeline_variables(pipeline["id"], DEBUG)
                        or get_env_from_job_trace(pipeline["id"], DEBUG))
        if DEBUG:
            print(f" ENV={pipeline_env!r}", file=sys.stderr)
        if pipeline_env == env:
            matching.append(pipeline)

    matching.reverse()
    return matching


def find_pipelines_in_range(env: str, since: datetime, until: datetime) -> list[dict]:
    if IS_CI:
        return _find_pipelines_ci(env, since, until)
    return _find_pipelines_local(env, since, until)


# ---------------------------------------------------------------------------
# Trend analysis
# ---------------------------------------------------------------------------
def analyze_trends(pipeline_runs: list[dict]) -> dict:
    total_runs = len(pipeline_runs)
    test_stats: dict[str, dict] = {}

    for run in pipeline_runs:
        for test_key, info in run["failures"].items():
            if test_key not in test_stats:
                test_stats[test_key] = {
                    "fail_count": 0,
                    "run_dates": [],
                    "fail_days": [],
                    "errors": [],
                    "info": {},
                }
            stats = test_stats[test_key]
            stats["fail_count"] += 1
            stats["run_dates"].append(run["date"])
            if run["date"] not in stats["fail_days"]:
                stats["fail_days"].append(run["date"])
            stats["info"] = info
            if info.get("error") and info["error"] not in stats["errors"]:
                stats["errors"].append(info["error"])

    persistent = {}
    flaky = {}
    for test_key, stats in test_stats.items():
        if stats["fail_count"] == total_runs:
            persistent[test_key] = stats
        else:
            flaky[test_key] = stats

    return {
        "total_runs": total_runs,
        "persistent": persistent,
        "flaky": flaky,
    }


def reclassify_by_tid(trends: dict, pipeline_runs: list[dict]) -> dict:
    all_tests = {**trends["persistent"], **trends["flaky"]}
    if not all_tests:
        return trends

    tid_groups: dict[str, list[str]] = defaultdict(list)
    for test_key, stats in all_tests.items():
        tid = _extract_tid(stats["info"])
        key = tid if tid else f"_notid_{test_key}"
        tid_groups[key].append(test_key)

    total_runs = trends["total_runs"]
    persistent_keys: set[str] = set()
    for group_key, test_keys in tid_groups.items():
        runs_with_failure = sum(
            1 for run in pipeline_runs
            if any(tk in run["failures"] for tk in test_keys)
        )
        if runs_with_failure >= total_runs:
            persistent_keys.update(test_keys)

    return {
        "total_runs": total_runs,
        "persistent": {k: v for k, v in all_tests.items() if k in persistent_keys},
        "flaky": {k: v for k, v in all_tests.items() if k not in persistent_keys},
    }


# ---------------------------------------------------------------------------
# Slack formatting helpers (tid grouping)
# ---------------------------------------------------------------------------
def _extract_tid(info: dict) -> str:
    for tag in info.get("tags", []):
        if tag.startswith("@tid:"):
            return tag[1:]
    return ""


def _group_by_tid(tests_dict: dict) -> list[tuple[str, list[tuple[str, dict]]]]:
    groups: dict[str, list[tuple[str, dict]]] = defaultdict(list)
    for test_key, stats in tests_dict.items():
        tid = _extract_tid(stats["info"])
        key = tid if tid else f"_notid_{test_key}"
        groups[key].append((test_key, stats))
    for key in groups:
        groups[key].sort(key=lambda x: x[1]["fail_count"], reverse=True)
    return sorted(
        groups.items(),
        key=lambda x: sum(s["fail_count"] for _, s in x[1]),
        reverse=True,
    )


# ---------------------------------------------------------------------------
# Slack message builder (standard mode)
# ---------------------------------------------------------------------------
def _standard_test_section(blocks: list, title: str, tests_dict: dict,
                           total_runs: int, show_dates: bool):
    if not tests_dict:
        return
    sorted_groups = _group_by_tid(tests_dict)
    lines = [f"*{title} ({len(sorted_groups)})*"]
    for n, (group_key, group_tests) in enumerate(sorted_groups[:15], start=1):
        is_tid_group = not group_key.startswith("_notid_")
        first_info = group_tests[0][1]["info"]

        total_failures = sum(s["fail_count"] for _, s in group_tests)
        if is_tid_group:
            file_name = first_info.get("file", "")
            problems = f"{len(group_tests)} problem{'s' if len(group_tests) > 1 else ''}"
            test_lines = [f"{n}. *[{group_key}] ({file_name}) — {problems}, {total_failures} failure{'s' if total_failures != 1 else ''}*"]
            if show_dates:
                all_days = sorted(set(d for _, s in group_tests for d in s["fail_days"]))
                test_lines.append(f"     Failed on: {', '.join(all_days)}")
        else:
            test_key, stats = group_tests[0]
            label = test_label(test_key, first_info)
            test_lines = [f"{n}. *{label}*"]

        for sub_n, (test_key, stats) in enumerate(group_tests, start=1):
            info = stats["info"]
            sub_indent = "          " if is_tid_group else "     "

            if is_tid_group:
                line = info.get("line")
                test_title = test_key.split(" (")[0] if " (" in test_key else test_key
                describes = info.get("describes", [])
                line_ref = f":{line}" if line else ""
                if describes:
                    sub_label = f"({line_ref}) {' > '.join(describes)} — {test_title}"
                else:
                    sub_label = f"({line_ref}) {test_title}"
                test_lines.append(f"     {n}.{sub_n}. {sub_label}")

            if show_dates:
                test_lines.append(
                    f"{sub_indent}Failed in: {stats['fail_count']}/{total_runs} runs "
                    f"({', '.join(stats['fail_days'])})")
            else:
                test_lines.append(f"{sub_indent}Failed in: {stats['fail_count']}/{total_runs} runs")

            error_steps = info.get("error_steps", [])
            if error_steps:
                test_lines.append(f"{sub_indent}_Steps:_")
                indent = sub_indent + "     "
                bullets = ["•", "◦", "▪", "‣"]
                for depth, step in enumerate(error_steps):
                    bullet = bullets[min(depth, len(bullets) - 1)]
                    test_lines.append(f"{indent}{bullet} {step}")
                    indent += "     "

            err = stats["errors"][0] if stats["errors"] else ""
            if err:
                err_short = (err[:140] + "…") if len(err) > 140 else err
                test_lines.append(f"{sub_indent}_Error:_ `{err_short}`")

        projected = len("\n".join(lines)) + len("\n".join(test_lines)) + 1
        if projected > 2800 and lines:
            flush_section(blocks, lines)
            lines = []
        lines.extend(test_lines)

    if len(sorted_groups) > 15:
        lines.append(f"… and {len(sorted_groups) - 15} more")
    flush_section(blocks, lines)


# ---------------------------------------------------------------------------
# Slack message builder (AI mode)
# ---------------------------------------------------------------------------
def _ai_trend_sections(blocks: list, ai_summary: dict, trends: dict, id_map: dict):
    overall = ai_summary.get("overall_summary", "")
    if overall:
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": f"*AI Overview:* _{overall}_"}})

    for section_key, emoji, title in [
        ("persistent", "🔴", "Persistent Failures — failed in every run"),
        ("flaky", "🟡", "Flaky Tests — failed intermittently"),
    ]:
        group_data = ai_summary.get(section_key, {})
        items = trends.get(section_key, {})
        if not items:
            continue

        summary = group_data.get("summary", "")
        ai_tests = group_data.get("tests", [])
        total_runs = trends["total_runs"]
        show_dates = section_key == "flaky"

        ai_data_map = {}
        for t in ai_tests:
            if not isinstance(t, dict):
                continue
            test_key = id_map.get(t.get("id"), "")
            if test_key:
                ai_data_map[test_key] = t

        sorted_groups = _group_by_tid(items)
        lines = [f"*{emoji} {title} ({len(sorted_groups)})*"]
        if summary:
            lines.append(f"_{summary}_")

        for n, (group_key, group_tests) in enumerate(sorted_groups[:15], start=1):
            is_tid_group = not group_key.startswith("_notid_")
            first_info = group_tests[0][1]["info"]

            total_failures = sum(s["fail_count"] for _, s in group_tests)
            if is_tid_group:
                file_name = first_info.get("file", "")
                problems = f"{len(group_tests)} problem{'s' if len(group_tests) > 1 else ''}"
                test_lines = [f"{n}. *[{group_key}] ({file_name}) — {problems}, {total_failures} failure{'s' if total_failures != 1 else ''}*"]
                if show_dates:
                    all_days = sorted(set(d for _, s in group_tests for d in s["fail_days"]))
                    test_lines.append(f"     Failed on: {', '.join(all_days)}")
            else:
                test_key = group_tests[0][0]
                label = test_label(test_key, first_info)
                test_lines = [f"{n}. *{label}*"]

            for sub_n, (test_key, stats) in enumerate(group_tests, start=1):
                info = stats["info"]
                sub_indent = "          " if is_tid_group else "     "

                if is_tid_group:
                    line = info.get("line")
                    test_title = test_key.split(" (")[0] if " (" in test_key else test_key
                    describes = info.get("describes", [])
                    line_ref = f":{line}" if line else ""
                    if describes:
                        sub_label = f"({line_ref}) {' > '.join(describes)} — {test_title}"
                    else:
                        sub_label = f"({line_ref}) {test_title}"
                    test_lines.append(f"     {n}.{sub_n}. {sub_label}")

                fail_count = stats.get("fail_count", 0)
                if fail_count:
                    fail_days = stats.get("fail_days", [])
                    if show_dates and fail_days:
                        test_lines.append(
                            f"{sub_indent}Failed in: {fail_count}/{total_runs} runs "
                            f"({', '.join(fail_days)})")
                    else:
                        test_lines.append(f"{sub_indent}Failed in: {fail_count}/{total_runs} runs")

                error_steps = info.get("error_steps", [])
                if error_steps:
                    test_lines.append(f"{sub_indent}_Steps:_")
                    indent = sub_indent + "     "
                    bullets = ["•", "◦", "▪", "‣"]
                    for depth, step in enumerate(error_steps):
                        bullet = bullets[min(depth, len(bullets) - 1)]
                        test_lines.append(f"{indent}{bullet} {step}")
                        indent += "     "

                ai_data = ai_data_map.get(test_key, {})
                root_cause = ai_data.get("root_cause", "")
                analysis = ai_data.get("analysis", "")
                detail_parts = []
                if root_cause:
                    detail_parts.append(f"_[{root_cause}]_")
                if analysis:
                    detail_parts.append(analysis)
                if detail_parts:
                    test_lines.append(f"{sub_indent}_Analysis:_")
                    test_lines.append(f"{sub_indent}     " + " — ".join(detail_parts))

            projected = len("\n".join(lines)) + len("\n".join(test_lines)) + 1
            if projected > 2800 and lines:
                flush_section(blocks, lines)
                lines = []
            lines.extend(test_lines)

        if len(sorted_groups) > 15:
            lines.append(f"… and {len(sorted_groups) - 15} more")
        flush_section(blocks, lines)


# ---------------------------------------------------------------------------
# Build full Slack message
# ---------------------------------------------------------------------------
def build_slack_message(trends: dict, env: str, mode: str,
                        date_from: str, date_to: str,
                        pipeline_runs: list[dict],
                        weekdays_in_range: int,
                        ai_summary: dict | None = None,
                        ai_id_map: dict | None = None) -> dict:
    persistent = trends["persistent"]
    flaky = trends["flaky"]
    total_runs = trends["total_runs"]

    period_label = "Weekly" if mode == "week" else "Monthly"
    title = f"{period_label} Playwright Trends — {env} ({date_from} → {date_to})"
    if ai_summary:
        title += " (AI)"

    pipeline_links = []
    for run in pipeline_runs:
        p = run["pipeline"]
        pipeline_links.append(f"<{p['web_url']}|{run['date']}>")

    run_days = len({run["date"] for run in pipeline_runs})

    blocks = [
        {"type": "header", "text": {"type": "plain_text", "text": title}},
        {"type": "section", "text": {"type": "mrkdwn", "text":
            f"*Pipeline runs:* {total_runs} across {run_days} days "
            f"(of {weekdays_in_range} weekdays in range)\n"
            f"*Pipelines:* {', '.join(pipeline_links)}"
        }},
        {"type": "section", "text": {"type": "mrkdwn", "text":
            f"*Unique failing tests:* {len(_group_by_tid(persistent)) + len(_group_by_tid(flaky))}\n"
            f"*Persistent* (every run): {len(_group_by_tid(persistent))}\n"
            f"*Flaky* (some runs): {len(_group_by_tid(flaky))}"
        }},
        {"type": "divider"},
    ]

    if ai_summary:
        _ai_trend_sections(blocks, ai_summary, trends, ai_id_map or {})
    else:
        _standard_test_section(
            blocks, "🔴 Persistent Failures — failed in every run",
            persistent, total_runs, show_dates=False)
        _standard_test_section(
            blocks, "🟡 Flaky Tests — failed intermittently",
            flaky, total_runs, show_dates=True)

    if not persistent and not flaky:
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text":
            f"✅ No test failures in {env} during this period."}})

    return {"blocks": blocks}


# ---------------------------------------------------------------------------
# AI summary via Ollama
# ---------------------------------------------------------------------------
def generate_ai_trend_summary(trends: dict, env: str, mode: str) -> tuple[dict | None, dict]:
    persistent = trends["persistent"]
    flaky = trends["flaky"]
    total_runs = trends["total_runs"]

    if not persistent and not flaky:
        return None, {}

    id_map = {}
    next_id = [0]

    def format_tests(tests_dict: dict) -> list[dict]:
        items = []
        for test_key in sorted(tests_dict):
            stats = tests_dict[test_key]
            info = stats["info"]
            entry = {
                "id": next_id[0],
                "test": test_key,
                "file": info.get("file", ""),
                "fail_count": stats["fail_count"],
                "total_runs": total_runs,
                "fail_rate": f"{stats['fail_count'] / total_runs * 100:.0f}%",
                "failed_on": stats["fail_days"],
                "errors": stats["errors"][:3],
                "tags": info.get("tags", []),
            }
            if info.get("describes"):
                entry["describes"] = info["describes"]
            if info.get("error_steps"):
                entry["error_steps"] = info["error_steps"]
            id_map[next_id[0]] = test_key
            next_id[0] += 1
            items.append(entry)
        return items

    prompt_data = json.dumps({
        "environment": env,
        "period": mode,
        "total_runs": total_runs,
        "persistent_failures": format_tests(persistent),
        "flaky_tests": format_tests(flaky),
    }, indent=2)

    period_word = "weekly" if mode == "week" else "monthly"
    prompt = (
        f"You are a QA engineer analyzing Playwright E2E test failure trends from "
        f"{period_word} nightly pipeline runs against the {env} environment.\n\n"
        f"Below is a JSON object with test failures grouped into:\n"
        f"- persistent_failures: tests that failed in every single run\n"
        f"- flaky_tests: tests that failed in some runs but not others\n\n"
        f"Each test entry has:\n"
        f"- id: unique numeric identifier — you MUST return this in your response\n"
        f"- test: test name\n"
        f"- file: spec file\n"
        f"- fail_count / total_runs / fail_rate: how often it failed\n"
        f"- failed_on: dates when it failed\n"
        f"- errors: error message snippets (up to 3)\n"
        f"- tags: test tags\n"
        f"- describes (optional): the test.describe chain the test is nested in\n"
        f"- error_steps (optional): the ordered step path leading to the failure\n\n"
        f"Analyze the trends and produce a JSON response with this exact structure:\n"
        f"{{\n"
        f'  "overall_summary": "2-3 sentence overview of the health of the {env} test suite this {period_word}",\n'
        f'  "persistent": {{\n'
        f'    "summary": "Pattern analysis for persistent failures (1-2 sentences)",\n'
        f'    "tests": [\n'
        f'      {{\n'
        f'        "id": 0,\n'
        f'        "analysis": "What likely went wrong (1-2 sentences)",\n'
        f'        "root_cause": "Short category, e.g. API timeout, Element not found, Auth issue, Data setup",\n'
        f'        "priority": "high|medium|low"\n'
        f"      }}\n"
        f"    ]\n"
        f"  }},\n"
        f'  "flaky": {{\n'
        f'    "summary": "Pattern analysis for flaky tests (1-2 sentences)",\n'
        f'    "tests": [...]\n'
        f"  }}\n"
        f"}}\n\n"
        f"Rules:\n"
        f"- Include every test from the input — do not skip any.\n"
        f"- Each test MUST include the numeric 'id' from the input.\n"
        f"- If a group has no failures, set summary to \"No failures\" and tests to [].\n"
        f"- Be concise and focus on actionable insights.\n"
        f"- Group similar root causes when describing the summary.\n"
        f"- Priority: high = blocks releases, medium = needs attention, low = cosmetic/rare.\n\n"
        f"Test failure data:\n{prompt_data}"
    )

    print("Generating AI trend summary via Ollama…", file=sys.stderr)
    summary = call_ollama(prompt, timeout=300)
    if summary:
        print("AI trend summary generated.", file=sys.stderr)
    return summary, id_map


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def _count_weekdays(start: date, end: date) -> int:
    count = 0
    d = start
    while d <= end:
        if d.weekday() < 5:
            count += 1
        d += timedelta(days=1)
    return count


def main():
    global AI_MODE
    if not DRY_RUN and not SLACK_WEBHOOK_URL:
        print("ERROR: SLACK_WEBHOOK_URL is not set (or pass --dry-run)", file=sys.stderr)
        sys.exit(1)

    if AI_MODE and not check_ollama_available():
        AI_MODE = False

    now = datetime.now(timezone.utc)
    days = 7 if MODE == "week" else 30
    since = now - timedelta(days=days)

    weekdays = _count_weekdays(since.date(), now.date())
    date_from = since.strftime("%Y-%m-%d")
    date_to = now.strftime("%Y-%m-%d")

    print(f"Finding {ENV} pipelines from {date_from} to {date_to}…", file=sys.stderr)
    pipelines = find_pipelines_in_range(ENV, since, now)
    print(f"Found {len(pipelines)} {ENV} pipeline(s).", file=sys.stderr)

    if not pipelines:
        print(f"ERROR: no {ENV} pipelines found in the last {days} days", file=sys.stderr)
        sys.exit(2)

    pipeline_runs = []
    for i, pipeline in enumerate(pipelines):
        pid = pipeline["id"]
        p_date = pipeline.get("created_at", "")[:10]
        print(f"  [{i + 1}/{len(pipelines)}] Processing pipeline {pid} ({p_date})…", file=sys.stderr)

        jobs = get_pipeline_jobs(pid)
        report_job_id = get_job_id_by_name(jobs, ARTIFACT_JOB_NAME)
        if not report_job_id:
            if DEBUG:
                print(f"    Skipping: no '{ARTIFACT_JOB_NAME}' job found", file=sys.stderr)
            continue

        try:
            html = download_html_report(report_job_id)
            failures = extract_failures(html)
        except Exception as exc:
            print(f"    WARNING: could not extract report from pipeline {pid}: {exc}", file=sys.stderr)
            continue

        failed_jobs = get_failed_test_jobs(jobs)
        pipeline_runs.append({
            "pipeline": pipeline,
            "failures": failures,
            "failed_jobs": failed_jobs,
            "date": p_date,
        })

    if not pipeline_runs:
        print(f"ERROR: no usable reports found among {len(pipelines)} pipelines", file=sys.stderr)
        sys.exit(3)

    print(f"Analyzing trends across {len(pipeline_runs)} run(s)…", file=sys.stderr)
    trends = analyze_trends(pipeline_runs)
    trends = reclassify_by_tid(trends, pipeline_runs)

    ai_summary, ai_id_map = (None, {})
    if AI_MODE:
        ai_summary, ai_id_map = generate_ai_trend_summary(trends, ENV, MODE)

    payload = build_slack_message(
        trends, ENV, MODE, date_from, date_to,
        pipeline_runs, weekdays,
        ai_summary=ai_summary, ai_id_map=ai_id_map,
    )
    post_to_slack(payload, dry_run=DRY_RUN)
    print(f"Posted {ENV} {'weekly' if MODE == 'week' else 'monthly'} trend analysis.")


if __name__ == "__main__":
    main()
