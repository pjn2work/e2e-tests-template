#!/usr/bin/env python3
"""
Analyze Playwright test failures from a single GitLab pipeline,
including all retried job runs.

Accepts a pipeline ID or full URL as argument:
  python -m pipeline_analysis.analyze_single 2901451091
  python -m pipeline_analysis.analyze_single https://gitlab.example.com/group/project/-/pipelines/2901451091

For jobs whose latest run is still failed, all previous retry runs
are inspected (via per-job Playwright HTML reports) and failures are
merged. This surfaces patterns such as "timeout on every attempt".

Supports two authentication modes:
  1. CI mode (inside GitLab CI): uses CI_JOB_TOKEN automatically.
  2. Local mode: requires GITLAB_API_TOKEN (or GITLAB_TOKEN) with read_api scope,
     GITLAB_PROJECT (project path or ID) and, for self-managed GitLab, GITLAB_API_URL.
     See gitlab_api.py for every variable.

Optional:
  --slack           Post results to Slack (requires SLACK_WEBHOOK_URL)
  --dry-run         Print the Slack message instead of posting it
  --ai              Use local Ollama to produce an AI summary (local only)
  --no-debug        Suppress debug info
"""

import re
import sys
import json
import argparse
from collections import defaultdict
from datetime import datetime, timezone

from .gitlab_api import (
    GITLAB_API_URL, PROJECT_ID_ENCODED, HEADERS,
    print_auth_mode,
    get_env_from_pipeline_variables, get_env_from_job_trace,
    get_pipeline_jobs, get_failed_test_jobs, TEST_STAGE_PREFIX,
)
from .report_parser import download_html_report_fast, extract_failures
from .slack_utils import (
    SLACK_WEBHOOK_URL,
    test_label, flush_section, post_to_slack,
    check_ollama_available, call_ollama,
)

import zipfile

import requests

# Flush a Slack section before it reaches Slack's 3000-char section limit
SLACK_SECTION_FLUSH_CHARS = 2800
SLACK_MAX_FAILURES_SHOWN = 15


# ---------------------------------------------------------------------------
# CLI args
# ---------------------------------------------------------------------------
def parse_pipeline_arg(value: str) -> int:
    value = value.strip()
    if value.isdigit():
        return int(value)
    match = re.search(r'/pipelines/(\d+)(?:[/?#]|$)', value)
    if match:
        return int(match.group(1))
    raise argparse.ArgumentTypeError(f"Cannot extract pipeline ID from: {value}")


_parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
_parser.add_argument("pipeline", type=parse_pipeline_arg, help="pipeline ID or full GitLab URL")
_parser.add_argument("--slack", action="store_true", help="post results to Slack")
_parser.add_argument("--dry-run", "--dryrun", action="store_true", help="print the Slack message instead of posting it")
_parser.add_argument("--no-debug", action="store_true", help="suppress debug info")
_parser.add_argument("--ai", action="store_true", help="use local Ollama to produce an AI summary (local only)")
_args = _parser.parse_args()

PIPELINE_ID: int = _args.pipeline
DRY_RUN = _args.dry_run
DEBUG = not _args.no_debug
AI_MODE = _args.ai
SLACK_MODE = _args.slack or _args.dry_run

print_auth_mode(DEBUG)


# ---------------------------------------------------------------------------
# Pipeline info
# ---------------------------------------------------------------------------
def get_pipeline_info(pipeline_id: int) -> dict:
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipelines/{pipeline_id}"
    resp = requests.get(url, headers=HEADERS, timeout=30)
    resp.raise_for_status()
    return resp.json()


def resolve_env(pipeline_id: int) -> str:
    env = get_env_from_pipeline_variables(pipeline_id, DEBUG)
    if env:
        return env
    return get_env_from_job_trace(pipeline_id, DEBUG)


# ---------------------------------------------------------------------------
# Retry-aware failure collection
# ---------------------------------------------------------------------------
def collect_retry_failures(pipeline_id: int) -> tuple[dict, dict, list[dict]]:
    """
    Collects failures from all runs of every test job whose latest run failed.

    Each job's per-run Playwright HTML report (playwright-report/index.html)
    is downloaded and parsed with the same extract_failures() used elsewhere.

    Failures are keyed per job ("<job_name>::<test_key>") because the same
    test can run in several jobs (e.g. a @level:critical + @release test runs
    in both the -ch and -release jobs), and each job has its own run count.

    Returns:
        merged_failures: {"<job_name>::<test_key>": {test, file, tags, error_steps,
                                     describes, line, job_name, stage,
                                     errors_by_run, run_ids, total_runs}}
        job_stats:       {job_name: {stage, runs: [{job_id, status, failure_count,
                                                    report_error}]}}
        failed_jobs:     list of latest-run failed jobs (for breakdown display)
    """
    all_jobs = get_pipeline_jobs(pipeline_id, include_retried=True)

    by_name: dict[str, list[dict]] = defaultdict(list)
    for job in all_jobs:
        by_name[job["name"]].append(job)
    for name in by_name:
        by_name[name].sort(key=lambda j: j["id"])

    merged_failures: dict[str, dict] = {}
    job_stats: dict[str, dict] = {}

    for job_name, runs in by_name.items():
        latest = runs[-1]
        if not latest["stage"].startswith(TEST_STAGE_PREFIX):
            continue
        if latest["status"] != "failed":
            if len(runs) > 1 and DEBUG:
                print(f"  {job_name}: {len(runs)} run(s) — latest passed ✓ (skipping)", file=sys.stderr)
            continue

        stats: dict = {"stage": latest["stage"], "runs": []}

        for run in runs:
            report_error = None
            try:
                html = download_html_report_fast(run["id"])
                run_failures = extract_failures(html)
            except (requests.RequestException, KeyError, ValueError, zipfile.BadZipFile) as exc:
                run_failures = {}
                report_error = f"{type(exc).__name__}: {exc}"
                print(f"  WARNING: could not read report for {job_name} run {run['id']}: "
                      f"{report_error}", file=sys.stderr)

            stats["runs"].append({
                "job_id": run["id"],
                "status": run["status"],
                "failure_count": len(run_failures),
                "report_error": report_error,
            })
            if DEBUG and not report_error:
                print(f"  {job_name} run {run['id']}: {run['status']} — "
                      f"{len(run_failures)} failure(s)", file=sys.stderr)

            for test_key, info in run_failures.items():
                merge_key = f"{job_name}::{test_key}"
                if merge_key not in merged_failures:
                    merged_failures[merge_key] = {
                        "test": test_key,
                        "file": info["file"],
                        "line": info.get("line"),
                        "tags": info.get("tags", []),
                        "describes": info.get("describes", []),
                        "error_steps": info.get("error_steps", []),
                        "job_name": job_name,
                        "stage": latest["stage"],
                        "errors_by_run": {},
                        "run_ids": [],
                        "total_runs": len(runs),
                    }
                merged_failures[merge_key]["run_ids"].append(run["id"])
                merged_failures[merge_key]["errors_by_run"][run["id"]] = info.get("error", "")

        job_stats[job_name] = stats

    latest_jobs = [runs[-1] for runs in by_name.values()]
    failed_jobs = get_failed_test_jobs(latest_jobs)

    return merged_failures, job_stats, failed_jobs


def unreadable_runs(job_stats: dict) -> list[tuple[str, dict]]:
    return [
        (job_name, r)
        for job_name, stats in sorted(job_stats.items())
        for r in stats["runs"]
        if r.get("report_error")
    ]


# ---------------------------------------------------------------------------
# Pattern detection
# ---------------------------------------------------------------------------
def detect_error_patterns(merged_failures: dict) -> list[dict]:
    pattern_counts: dict[str, int] = defaultdict(int)
    total = 0
    for data in merged_failures.values():
        total += len(data["run_ids"])
        for err in data["errors_by_run"].values():
            if "Timeout" in err or "timeout" in err:
                pattern_counts["Timeout"] += 1
            elif "toBeVisible" in err or "not found" in err.lower():
                pattern_counts["Element not found"] += 1
            elif "toHaveText" in err or "toContainText" in err:
                pattern_counts["Text mismatch"] += 1
            elif "strict mode violation" in err:
                pattern_counts["Strict mode (multiple matches)"] += 1
            elif "toHaveURL" in err:
                pattern_counts["URL mismatch / navigation"] += 1
            elif "net::" in err.lower() or "ERR_" in err:
                pattern_counts["Network error"] += 1
            else:
                pattern_counts["Other"] += 1

    return sorted(
        [{"pattern": p, "count": c, "total": total, "pct": round(100 * c / total) if total else 0}
         for p, c in pattern_counts.items()],
        key=lambda x: -x["count"],
    )


# ---------------------------------------------------------------------------
# Terminal output
# ---------------------------------------------------------------------------
def print_terminal_report(pipeline: dict, env: str,
                          merged_failures: dict, job_stats: dict):
    print(f"\n{'=' * 60}")
    print(f"Pipeline #{pipeline['id']}  —  {env}")
    print(f"{'=' * 60}")
    print(f"  URL:     {pipeline['web_url']}")
    print(f"  Ref:     {pipeline.get('ref', '?')}")
    print(f"  Status:  {pipeline.get('status', '?')}")
    created = pipeline.get("created_at", "")
    if created:
        print(f"  Created: {created}")
    print()

    # Job retry summary
    if job_stats:
        print(f"  {'—' * 56}")
        print(f"  Jobs with failed latest run:")
        print(f"  {'—' * 56}")
        for job_name, stats in sorted(job_stats.items()):
            runs = stats["runs"]
            total = len(runs)
            failed_count = sum(1 for r in runs if r["status"] == "failed")
            total_failures = sum(r["failure_count"] for r in runs)
            if total == 1:
                print(f"  {job_name}: 1 run — {runs[0]['failure_count']} failure(s)")
            else:
                print(f"  {job_name}: {total} run(s) ({failed_count} failed) — "
                      f"{total_failures} failure(s) across all runs")
                for i, r in enumerate(runs, start=1):
                    status_icon = "✗" if r["status"] == "failed" else "✓"
                    print(f"    run {i} (job {r['job_id']}): {status_icon} {r['status']} "
                          f"— {r['failure_count']} failure(s)")
        print()

    unreadable = unreadable_runs(job_stats)
    if unreadable:
        print(f"  {'—' * 56}")
        print(f"  ⚠️  Unreadable reports ({len(unreadable)}) — analysis is incomplete:")
        print(f"  {'—' * 56}")
        for job_name, r in unreadable:
            print(f"  {job_name} (job {r['job_id']}): {r['report_error']}")
        print()

    if not merged_failures:
        if unreadable:
            print("  ⚠️  No failures parsed, but some reports could not be read (see above).")
        else:
            print("  ✅ No test failures.")
        print()
        return

    # Classify: persistent vs intermittent
    persistent = {k: v for k, v in merged_failures.items() if len(v["run_ids"]) == v["total_runs"]}
    intermittent = {k: v for k, v in merged_failures.items() if len(v["run_ids"]) < v["total_runs"]}

    unique_count = len(merged_failures)
    total_occurrences = sum(len(v["run_ids"]) for v in merged_failures.values())
    print(f"  Unique failures: {unique_count}  |  Total occurrences across runs: {total_occurrences}")
    print()

    # Error patterns
    patterns = detect_error_patterns(merged_failures)
    if patterns:
        print(f"  {'—' * 56}")
        print(f"  Error Patterns (across all runs):")
        print(f"  {'—' * 56}")
        for p in patterns:
            bar = "█" * max(1, p["pct"] // 5)
            print(f"  {bar} {p['pattern']}: {p['count']}/{p['total']} ({p['pct']}%)")
        print()

    # Persistent failures
    if persistent:
        print(f"  {'—' * 56}")
        print(f"  Persistent Failures — failed in EVERY run ({len(persistent)}):")
        print(f"  {'—' * 56}")
        _print_failure_list(persistent, show_run_count=True)

    # Intermittent failures
    if intermittent:
        print(f"  {'—' * 56}")
        print(f"  Intermittent Failures — failed in SOME runs ({len(intermittent)}):")
        print(f"  {'—' * 56}")
        _print_failure_list(intermittent, show_run_count=True)


def _print_failure_list(failures: dict, show_run_count: bool = False):
    for n, (_, data) in enumerate(sorted(failures.items()), start=1):
        name = data["test"]
        file_name = data["file"]
        line = data.get("line")
        file_ref = f"{file_name}:{line}" if line else file_name
        job_name = data.get("job_name", "?")

        run_info = ""
        if show_run_count and data["total_runs"] > 1:
            run_info = f"  [{len(data['run_ids'])}/{data['total_runs']} runs]"

        tags = data.get("tags", [])
        tid = ""
        for tag in tags:
            if tag.startswith("@tid:"):
                tid = f" [{tag[1:]}]"
                break

        print(f"  {n}. [{job_name}]{tid} {name}")
        print(f"     ({file_ref}){run_info}")

        error_steps = data.get("error_steps", [])
        if error_steps:
            print("     Steps:")
            indent = "       "
            for step in error_steps:
                print(f"{indent}→ {step}")
                indent += "  "

        errors = list(data.get("errors_by_run", {}).values())
        if errors:
            latest_err = errors[-1]
            err_short = (latest_err[:200] + "…") if len(latest_err) > 200 else latest_err
            print(f"     Error: {err_short}")

        print()


# ---------------------------------------------------------------------------
# AI summary (single pipeline variant)
# ---------------------------------------------------------------------------
def _format_failures_for_prompt(failures: dict) -> tuple[list[dict], dict]:
    items = []
    id_map = {}
    for i, (k, data) in enumerate(sorted(failures.items())):
        latest_error = list(data.get("errors_by_run", {}).values())[-1] if data.get("errors_by_run") else ""
        entry = {
            "id": i,
            "test": data["test"],
            "file": data["file"],
            "error": latest_error,
            "job": data.get("job_name", ""),
            "runs_failed": len(data.get("run_ids", [])),
            "total_runs": data.get("total_runs", 1),
            "tags": data.get("tags", []),
        }
        if data.get("describes"):
            entry["describes"] = data["describes"]
        if data.get("error_steps"):
            entry["error_steps"] = data["error_steps"]
        items.append(entry)
        id_map[i] = k
    return items, id_map


def generate_ai_summary(failures: dict) -> tuple[dict | None, dict]:
    if not failures:
        return None, {}

    items, id_map = _format_failures_for_prompt(failures)
    prompt_data = json.dumps(items, indent=2)

    prompt = (
        "You are a QA engineer analyzing Playwright E2E test failures from a single pipeline.\n"
        "Some jobs were retried — each test entry shows how many runs it failed in vs total runs.\n"
        "Below is a JSON array of test failures.\n"
        "Each test entry has:\n"
        "- id: unique numeric identifier — you MUST return this in your response\n"
        "- test: test name\n"
        "- file: spec file\n"
        "- error: error message from the latest run\n"
        "- job: CI job name\n"
        "- runs_failed / total_runs: how many runs this test failed in\n"
        "- tags: test tags\n"
        "- describes (optional): the test.describe chain — feature area and group\n"
        "- error_steps (optional): the ordered step path leading to the failure\n\n"
        "Analyze every failure and produce a JSON response with this exact structure:\n"
        "{\n"
        '  "summary": "Brief overall pattern analysis (2-3 sentences). '
        'Highlight persistent patterns across retries.",\n'
        '  "root_causes": [\n'
        '    {"category": "Short category name", "count": N, '
        '"description": "What this group has in common"}\n'
        "  ],\n"
        '  "tests": [\n'
        '    {\n'
        '      "id": 0,\n'
        '      "analysis": "What likely went wrong (1-2 sentences)",\n'
        '      "root_cause": "Short category"\n'
        "    }\n"
        "  ]\n"
        "}\n\n"
        "Rules:\n"
        "- Include every test from the input — do not skip any.\n"
        "- Each test MUST include the numeric 'id' from the input.\n"
        "- Pay special attention to tests that failed in every run (persistent).\n"
        "- Group similar root causes in root_causes.\n"
        "- Be concise and focus on actionable insights.\n\n"
        f"Test failure data:\n{prompt_data}"
    )

    print("Generating AI summary via Ollama…", file=sys.stderr)
    summary = _validate_ai_summary(call_ollama(prompt, timeout=180))
    if summary:
        print("AI summary generated.", file=sys.stderr)
    return summary, id_map


def _validate_ai_summary(summary) -> dict | None:
    """Return a well-shaped AI summary, or None to fall back to standard output."""
    if summary is None:
        return None
    if not isinstance(summary, dict):
        print("WARNING: AI summary is not a JSON object — falling back to standard output",
              file=sys.stderr)
        return None
    summary_text = summary.get("summary", "")
    root_causes = summary.get("root_causes", [])
    tests = summary.get("tests", [])
    return {
        "summary": summary_text if isinstance(summary_text, str) else "",
        "root_causes": [rc for rc in root_causes if isinstance(rc, dict)] if isinstance(root_causes, list) else [],
        "tests": [t for t in tests if isinstance(t, dict)] if isinstance(tests, list) else [],
    }


def print_ai_report(ai_summary: dict, failures: dict, id_map: dict):
    print(f"\n  {'—' * 56}")
    print(f"  AI Analysis")
    print(f"  {'—' * 56}")

    summary = ai_summary.get("summary", "")
    if summary:
        print(f"  {summary}")
        print()

    root_causes = ai_summary.get("root_causes", [])
    if root_causes:
        print("  Root cause groups:")
        for rc in root_causes:
            cat = rc.get("category", "?")
            count = rc.get("count", "?")
            desc = rc.get("description", "")
            print(f"    • {cat} ({count}): {desc}")
        print()

    tests = ai_summary.get("tests", [])
    if tests:
        print("  Per-test analysis:")
        for t in tests:
            if not isinstance(t, dict):
                continue
            test_id = t.get("id")
            test_key = id_map.get(test_id, "")
            data = failures.get(test_key, {})
            file_name = data.get("file", "")
            line = data.get("line")
            file_ref = f"{file_name}:{line}" if line else file_name
            root_cause = t.get("root_cause", "")
            analysis = t.get("analysis", "")
            run_info = f" [{len(data.get('run_ids', []))}/{data.get('total_runs', 1)} runs]" if data.get("total_runs", 1) > 1 else ""
            print(f"    {test_id}. [{data.get('job_name', '?')}] {data.get('test', test_key)} ({file_ref}){run_info}")
            if root_cause:
                print(f"       [{root_cause}] {analysis}")
            elif analysis:
                print(f"       {analysis}")
        print()


# ---------------------------------------------------------------------------
# Slack formatting (single pipeline)
# ---------------------------------------------------------------------------
def build_slack_message(pipeline: dict, env: str,
                        merged_failures: dict, job_stats: dict,
                        failed_jobs: list[dict],
                        ai_summary: dict | None = None,
                        ai_id_map: dict | None = None) -> dict:
    date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    title_suffix = " (AI)" if ai_summary else ""
    unique_count = len(merged_failures)
    total_occurrences = sum(len(v["run_ids"]) for v in merged_failures.values())
    persistent = {k: v for k, v in merged_failures.items() if len(v["run_ids"]) == v["total_runs"] and v["total_runs"] > 1}
    has_retries = any(len(s["runs"]) > 1 for s in job_stats.values())

    # Job retry summary lines
    job_lines = []
    for job_name, stats in sorted(job_stats.items()):
        runs = stats["runs"]
        if len(runs) == 1:
            job_lines.append(f"  • {job_name}: 1 run — {runs[0]['failure_count']} failure(s)")
        else:
            failed_count = sum(1 for r in runs if r["status"] == "failed")
            total_f = sum(r["failure_count"] for r in runs)
            job_lines.append(f"  • {job_name}: {len(runs)} runs ({failed_count} failed) — {total_f} failure(s)")

    stats_text = f"*Unique failures:* {unique_count}"
    if has_retries:
        stats_text += f"  |  *Total across runs:* {total_occurrences}"
        if persistent:
            stats_text += f"  |  *Persistent:* {len(persistent)}"

    blocks = [
        {"type": "header", "text": {"type": "plain_text",
            "text": f"Pipeline Report — {env} — {date_str}{title_suffix}"}},
        {"type": "section", "text": {"type": "mrkdwn", "text":
            f"*Pipeline:* <{pipeline['web_url']}|#{pipeline['id']}>  |  "
            f"*Ref:* {pipeline.get('ref', '?')}  |  "
            f"*Status:* {pipeline.get('status', '?')}"}},
        {"type": "section", "text": {"type": "mrkdwn", "text":
            stats_text + ("\n" + "\n".join(job_lines) if job_lines else "")}},
    ]

    # Error patterns
    patterns = detect_error_patterns(merged_failures)
    if patterns:
        pattern_lines = ["*Error Patterns:*"]
        for p in patterns:
            pattern_lines.append(f"  • {p['pattern']}: {p['count']}/{p['total']} ({p['pct']}%)")
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": "\n".join(pattern_lines)}})

    unreadable = unreadable_runs(job_stats)
    if unreadable:
        unreadable_lines = [f"*⚠️ Unreadable reports ({len(unreadable)}) — analysis is incomplete:*"]
        for job_name, r in unreadable:
            unreadable_lines.append(f"  • {job_name} (job {r['job_id']}): `{r['report_error'][:150]}`")
        flush_section(blocks, unreadable_lines)

    blocks.append({"type": "divider"})

    if not merged_failures:
        text = ("⚠️ No failures parsed, but some reports could not be read (see above)."
                if unreadable else "✅ No test failures.")
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": text}})
        return {"blocks": blocks}

    if ai_summary:
        summary_text = ai_summary.get("summary", "")
        root_causes = ai_summary.get("root_causes", [])
        tests = ai_summary.get("tests", [])
        id_map = ai_id_map or {}

        ai_lines = ["*🤖 AI Analysis*"]
        if summary_text:
            ai_lines.append(f"_{summary_text}_")
        if root_causes:
            ai_lines.append("")
            ai_lines.append("*Root causes:*")
            for rc in root_causes:
                cat = rc.get("category", "?")
                count = rc.get("count", "?")
                desc = rc.get("description", "")
                ai_lines.append(f"  • *{cat}* ({count}): {desc}")
        flush_section(blocks, ai_lines)

        lines = [f"*Failures ({unique_count})*"]
        for n, t in enumerate(tests[:SLACK_MAX_FAILURES_SHOWN], start=1):
            if not isinstance(t, dict):
                continue
            test_id = t.get("id")
            test_key = id_map.get(test_id, "")
            data = merged_failures.get(test_key, {})

            file_name = data.get("file", "")
            line_no = data.get("line")
            file_ref = f"{file_name}:{line_no}" if line_no else file_name
            run_info = f" [{len(data.get('run_ids', []))}/{data.get('total_runs', 1)} runs]" if data.get("total_runs", 1) > 1 else ""

            test_lines = [f"{n}. *[{data.get('job_name', '?')}] {data.get('test', test_key)}* ({file_ref}){run_info}"]

            error_steps = data.get("error_steps", [])
            if error_steps:
                test_lines.append("     _Steps:_")
                indent = "          "
                bullets = ["•", "◦", "▪", "‣"]
                for depth, step in enumerate(error_steps):
                    bullet = bullets[min(depth, len(bullets) - 1)]
                    test_lines.append(f"{indent}{bullet} {step}")
                    indent += "     "

            root_cause = t.get("root_cause", "")
            analysis = t.get("analysis", "")
            detail_parts = []
            if root_cause:
                detail_parts.append(f"_[{root_cause}]_")
            if analysis:
                detail_parts.append(analysis)
            if detail_parts:
                test_lines.append("     _Analysis:_")
                test_lines.append("          " + " — ".join(detail_parts))

            projected = len("\n".join(lines)) + len("\n".join(test_lines)) + 1
            if projected > SLACK_SECTION_FLUSH_CHARS and lines:
                flush_section(blocks, lines)
                lines = []
            lines.extend(test_lines)

        if len(tests) > SLACK_MAX_FAILURES_SHOWN:
            lines.append(f"… and {len(tests) - SLACK_MAX_FAILURES_SHOWN} more")
        flush_section(blocks, lines)
    else:
        # Group persistent vs intermittent
        persistent_f = {k: v for k, v in merged_failures.items() if len(v["run_ids"]) == v["total_runs"]}
        intermittent_f = {k: v for k, v in merged_failures.items() if len(v["run_ids"]) < v["total_runs"]}

        def _slack_failure_section(title, items):
            if not items:
                return
            lines = [f"*{title} ({len(items)})*"]
            for n, (_, data) in enumerate(sorted(items.items()), start=1):
                name = data["test"]
                file_name = data.get("file", "")
                line_no = data.get("line")
                file_ref = f"{file_name}:{line_no}" if line_no else file_name
                run_info = f" [{len(data['run_ids'])}/{data['total_runs']} runs]" if data["total_runs"] > 1 else ""
                job_name = data.get("job_name", "?")

                test_lines = [f"{n}. *[{job_name}] {name}*", f"     ({file_ref}){run_info}"]

                error_steps = data.get("error_steps", [])
                if error_steps:
                    test_lines.append("     _Steps:_")
                    indent = "          "
                    bullets = ["•", "◦", "▪", "‣"]
                    for depth, step in enumerate(error_steps):
                        bullet = bullets[min(depth, len(bullets) - 1)]
                        test_lines.append(f"{indent}{bullet} {step}")
                        indent += "     "

                errors = list(data.get("errors_by_run", {}).values())
                if errors:
                    err = errors[-1]
                    err_short = (err[:160] + "…") if len(err) > 160 else err
                    test_lines.append(f"     _Error:_ `{err_short}`")

                projected = len("\n".join(lines)) + len("\n".join(test_lines)) + 1
                if projected > SLACK_SECTION_FLUSH_CHARS and lines:
                    flush_section(blocks, lines)
                    lines = []
                lines.extend(test_lines)

                if n >= SLACK_MAX_FAILURES_SHOWN:
                    remaining = len(items) - SLACK_MAX_FAILURES_SHOWN
                    if remaining > 0:
                        lines.append(f"… and {remaining} more")
                    break
            flush_section(blocks, lines)

        if has_retries:
            _slack_failure_section("🔴 Persistent (failed in every run)", persistent_f)
            _slack_failure_section("🟡 Intermittent (failed in some runs)", intermittent_f)
        else:
            _slack_failure_section("🔴 Failures", merged_failures)

    return {"blocks": blocks}


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    global AI_MODE
    if SLACK_MODE and not DRY_RUN and not SLACK_WEBHOOK_URL:
        print("ERROR: SLACK_WEBHOOK_URL is not set (use --dry-run to test without Slack)", file=sys.stderr)
        sys.exit(1)

    if AI_MODE and not check_ollama_available():
        AI_MODE = False

    if DEBUG:
        print(f"Fetching pipeline {PIPELINE_ID}…", file=sys.stderr)

    pipeline = get_pipeline_info(PIPELINE_ID)
    env = resolve_env(PIPELINE_ID)

    if DEBUG:
        print(f"Pipeline #{pipeline['id']} — ENV={env} — status={pipeline.get('status')}", file=sys.stderr)

    status = pipeline.get("status", "")
    if status not in ("success", "failed"):
        print(f"WARNING: pipeline status is '{status}' — some jobs may not have artifacts yet",
              file=sys.stderr)

    if DEBUG:
        print(f"\nCollecting failures from all job runs (including retries)…", file=sys.stderr)

    merged_failures, job_stats, failed_jobs = collect_retry_failures(PIPELINE_ID)

    ai_summary, ai_id_map = generate_ai_summary(merged_failures) if AI_MODE else (None, {})

    print_terminal_report(pipeline, env, merged_failures, job_stats)

    if AI_MODE and ai_summary:
        print_ai_report(ai_summary, merged_failures, ai_id_map)

    if SLACK_MODE:
        payload = build_slack_message(pipeline, env, merged_failures, job_stats, failed_jobs,
                                      ai_summary=ai_summary, ai_id_map=ai_id_map)
        post_to_slack(payload, dry_run=DRY_RUN)
        if not DRY_RUN:
            print("Posted analysis to Slack.")


if __name__ == "__main__":
    main()
