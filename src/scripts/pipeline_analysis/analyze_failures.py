#!/usr/bin/env python3
"""
Compare Playwright nightly test failures between the latest scheduled pipelines of two
environments (default: QA and STG), and post an analysis to Slack.

The two environments come from --envs A,B or the COMPARE_ENVS variable (default "QA,STG").
A pipeline's environment is read from its ENV variable (schedule variables / pipeline variables),
falling back to the "ENV: <value>" line the test jobs print in their log.

Supports two authentication modes:
  1. CI mode (inside GitLab CI): uses CI_JOB_TOKEN automatically — no PAT needed.
     Uses the JOB-TOKEN header and CI_API_V4_URL / CI_PROJECT_ID predefined variables.
  2. Local mode: requires GITLAB_API_TOKEN (or GITLAB_TOKEN) with read_api scope and
     GITLAB_PROJECT (project path or ID). Uses the PRIVATE-TOKEN header against GITLAB_API_URL
     (default https://gitlab.com/api/v4).

CI mode cannot access /pipeline_schedules, so it finds pipelines via
GET /pipelines?source=schedule and reads ENV from each pipeline's job trace.

Required environment variables:
  SLACK_WEBHOOK_URL  - Slack incoming webhook URL (not required with --dry-run)

Optional:
  COMPARE_ENVS       - the two environments to compare, e.g. "QA,STG" (default) or "STG,PROD"
  SLACK_CHANNEL, PIPELINE_REF, ARTIFACT_JOB_NAME, OLLAMA_URL, OLLAMA_MODEL — see gitlab_api.py / slack_utils.py

CI-only (auto-set by GitLab):
  CI_JOB_TOKEN, CI_API_V4_URL, CI_PROJECT_ID

Local-only:
  GITLAB_API_TOKEN (or GITLAB_TOKEN)  - PAT with read_api scope
  GITLAB_PROJECT                      - project path ("group/project") or numeric ID
  GITLAB_API_URL                      - default https://gitlab.com/api/v4
"""

import os
import sys
import json
import argparse
from collections import defaultdict
from datetime import datetime, timezone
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
_parser.add_argument("--dry-run", "--dryrun", action="store_true", help="print the Slack message instead of posting it")
_parser.add_argument("--no-debug", action="store_true", help="suppress debug info while resolving pipelines")
_parser.add_argument("--ai", action="store_true", help="use local Ollama to produce an AI summary of failures (local only)")
_parser.add_argument("--envs", default=os.environ.get("COMPARE_ENVS", "QA,STG"),
                     help='the two environments to compare, comma-separated (default: $COMPARE_ENVS or "QA,STG")')
_args = _parser.parse_args()

_envs = [e.strip().upper() for e in _args.envs.split(",") if e.strip()]
if len(_envs) != 2 or _envs[0] == _envs[1]:
    _parser.error(f"--envs / COMPARE_ENVS must name two different environments, got {_args.envs!r}")
ENV_A, ENV_B = _envs

DRY_RUN = _args.dry_run
DEBUG = not _args.no_debug
AI_MODE = _args.ai

print_auth_mode(DEBUG)


# ---------------------------------------------------------------------------
# Pipeline discovery (ENV_A vs ENV_B comparison)
# ---------------------------------------------------------------------------
def find_latest_pipelines_ci():
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipelines"
    params = {
        "source": "schedule",
        "status": "success",
        "order_by": "id",
        "sort": "desc",
        "per_page": 20,
    }
    if PIPELINE_REF:
        params["ref"] = PIPELINE_REF

    resp = requests.get(url, headers=HEADERS, params=params, timeout=30)
    resp.raise_for_status()
    pipelines = resp.json()

    found = {ENV_A: None, ENV_B: None}
    for pipeline in pipelines:
        if found[ENV_A] and found[ENV_B]:
            break
        env = get_env_from_pipeline_variables(pipeline["id"], DEBUG) or get_env_from_job_trace(pipeline["id"], DEBUG)
        if DEBUG:
            print(f"DEBUG: pipeline {pipeline['id']} ENV={env!r}", file=sys.stderr)
        if env in found and found[env] is None:
            found[env] = pipeline

    return found[ENV_A], found[ENV_B]


def find_latest_pipelines_local():
    schedules_url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipeline_schedules"
    resp = requests.get(schedules_url, headers=HEADERS, params={"per_page": 100}, timeout=30)
    resp.raise_for_status()
    schedules = resp.json()

    found = {ENV_A: None, ENV_B: None}
    for schedule in schedules:
        if found[ENV_A] and found[ENV_B]:
            break
        if PIPELINE_REF and schedule.get("ref") not in (PIPELINE_REF, f"refs/heads/{PIPELINE_REF}"):
            continue
        detail_resp = requests.get(f"{schedules_url}/{schedule['id']}", headers=HEADERS, timeout=30)
        if detail_resp.status_code != 200:
            if DEBUG:
                print(f"DEBUG: could not fetch schedule {schedule['id']} detail: {detail_resp.status_code}", file=sys.stderr)
            continue
        detail = detail_resp.json()
        variables = {v["key"]: v["value"] for v in detail.get("variables", [])}
        schedule_env = variables.get("ENV", DEFAULT_ENV_VALUE).upper()
        last_pipeline = detail.get("last_pipeline")
        if DEBUG:
            print(f"DEBUG: schedule {schedule['id']} ({schedule.get('description')!r}) "
                  f"ENV={schedule_env!r} last_pipeline={last_pipeline and last_pipeline.get('id')} "
                  f"status={last_pipeline and last_pipeline.get('status')}", file=sys.stderr)
        if schedule_env not in found or found[schedule_env] is not None:
            continue
        if last_pipeline and last_pipeline.get("status") == "success":
            found[schedule_env] = last_pipeline

    return found[ENV_A], found[ENV_B]


def find_latest_pipelines():
    if IS_CI:
        return find_latest_pipelines_ci()
    return find_latest_pipelines_local()


# ---------------------------------------------------------------------------
# Diff + Slack formatting
# ---------------------------------------------------------------------------
def _feature_from_tags(tags: list, file_name: str) -> str:
    for tag in tags:
        if tag.startswith("@fg:"):
            return tag.split(":")[1]
    parts = file_name.replace("\\", "/").split("/")
    return parts[1] if len(parts) >= 2 else "unknown"


def _test_matches_job(tags: list, feature: str, job_name: str) -> bool:
    if not job_name.startswith(f"{feature}-"):
        return False
    suffix = job_name[len(feature) + 1:]
    if suffix == "ch":
        return any(t in ("@level:critical", "@level:high") for t in tags) and "@type:visual" not in tags
    if suffix == "ml":
        return any(t in ("@level:medium", "@level:low") for t in tags) and "@type:visual" not in tags
    if suffix == "release":
        return "@release" in tags
    if suffix == "visual":
        return "@type:visual" in tags
    return False


def _failure_breakdown(failures: dict, failed_jobs: list[dict]) -> tuple[int, str]:
    by_stage = defaultdict(lambda: defaultdict(int))
    for job in failed_jobs:
        by_stage[job["stage"]][job["name"]] = 0

    for info in failures.values():
        tags = info.get("tags", [])
        feature = _feature_from_tags(tags, info["file"])
        for job in failed_jobs:
            if _test_matches_job(tags, feature, job["name"]):
                by_stage[job["stage"]][job["name"]] += 1

    stage_order = ["test-critical-high", "test-medium-low", "test-release", "test-visual"]
    stage_order += sorted(s for s in by_stage if s not in stage_order)  # any other test-* stage
    total = 0
    lines = []
    for stage in stage_order:
        if stage not in by_stage:
            continue
        stage_total = sum(by_stage[stage].values())
        total += stage_total
        lines.append(f"  _*{stage}*_: {stage_total}")
        for job, count in sorted(by_stage[stage].items()):
            lines.append(f"    • {job}: {count}")
    return total, "\n".join(lines)


def _common_summary(both: set, a_failures: dict,
                     a_failed_jobs: list[dict], b_failed_jobs: list[dict]) -> str:
    if not both:
        return "*Common:* 0"
    common_failures = {k: a_failures[k] for k in both}
    common_job_names = {j["name"] for j in a_failed_jobs} & {j["name"] for j in b_failed_jobs}
    common_jobs = [j for j in a_failed_jobs if j["name"] in common_job_names]
    total, breakdown = _failure_breakdown(common_failures, common_jobs)
    header = f"*Common:* {total}"
    return f"{header}\n{breakdown}" if breakdown else header


def _env_summary(env: str, failures: dict, failed_jobs: list[dict]) -> str:
    total, breakdown = _failure_breakdown(failures, failed_jobs)
    header = f"*{env} failures:* {total}"
    return f"{header}\n{breakdown}" if breakdown else header


def _format_failures_for_prompt(failures: dict, keys, start_id: int = 0) -> tuple[list[dict], dict]:
    items = []
    id_map = {}
    for i, k in enumerate(sorted(keys), start=start_id):
        info = failures[k]
        entry = {
            "id": i,
            "test": k,
            "file": info["file"],
            "error": info["error"],
            "tags": info.get("tags", []),
        }
        if info.get("describes"):
            entry["describes"] = info["describes"]
        if info.get("error_steps"):
            entry["error_steps"] = info["error_steps"]
        items.append(entry)
        id_map[i] = k
    return items, id_map


def generate_ai_summary(a_failures: dict, b_failures: dict) -> tuple[dict | None, dict]:
    a_set = set(a_failures.keys())
    b_set = set(b_failures.keys())
    both = a_set & b_set
    a_only = a_set - b_set
    b_only = b_set - a_set

    if not (both or a_only or b_only):
        return None, {}

    both_items, both_map = _format_failures_for_prompt(a_failures, both, start_id=0)
    a_items, a_map = _format_failures_for_prompt(a_failures, a_only, start_id=len(both_map))
    b_items, b_map = _format_failures_for_prompt(b_failures, b_only, start_id=len(both_map) + len(a_map))
    id_map = {**both_map, **a_map, **b_map}

    prompt_data = json.dumps({
        f"failing_in_both_{ENV_A.lower()}_and_{ENV_B.lower()}": both_items,
        f"failing_in_{ENV_A.lower()}_only": a_items,
        f"failing_in_{ENV_B.lower()}_only": b_items,
    }, indent=2)

    prompt = (
        "You are a QA engineer analyzing Playwright E2E test failures from nightly pipeline runs "
        f"against two environments: {ENV_A} and {ENV_B}.\n"
        "Below is a JSON object with test failures grouped into three categories: "
        f"tests failing in both environments, tests failing only in {ENV_A}, and tests failing only in {ENV_B}.\n"
        "Each test entry has:\n"
        "- id: unique numeric identifier for this test — you MUST return this in your response\n"
        "- test: test name\n"
        "- file: spec file\n"
        "- error: error message snippet\n"
        "- tags: test tags\n"
        "- describes (optional): the test.describe chain the test is nested in — "
        "this tells you the feature area and test group the test belongs to\n"
        "- error_steps (optional): the ordered step path leading to the failure — "
        "this tells you exactly what the test was doing when it broke "
        "(e.g. ['stepLogin', 'stepFillCredentials'] means it failed while filling credentials during login)\n\n"
        "Use the describes and error_steps to understand what the test was trying to do at the moment of failure. "
        "This context is critical for accurate root cause analysis.\n\n"
        "Analyze every failure and produce a JSON response with this exact structure:\n"
        "{\n"
        '  "both": {\n'
        '    "summary": "Brief overall pattern analysis for tests failing in both environments (1-2 sentences)",\n'
        '    "tests": [\n'
        '      {\n'
        '        "id": 0,\n'
        '        "analysis": "What likely went wrong (1-2 sentences)",\n'
        '        "root_cause": "Short category, e.g. API timeout, Element not found, Auth issue, Data setup"\n'
        "      }\n"
        "    ]\n"
        "  },\n"
        '  "a_only": { "summary": "...", "tests": [...] },\n'
        '  "b_only": { "summary": "...", "tests": [...] }\n'
        "}\n\n"
        "Rules:\n"
        "- Include every test from the input — do not skip any.\n"
        "- Each test in your response MUST include the numeric 'id' from the input, not the test name.\n"
        "- If a group has no failures, set summary to \"No failures\" and tests to [].\n"
        "- Be concise and focus on actionable insights.\n"
        "- Group similar root causes when describing the summary.\n\n"
        f"Test failure data:\n{prompt_data}"
    )

    print("Generating AI summary via Ollama…", file=sys.stderr)
    summary = call_ollama(prompt, timeout=180)
    if summary:
        print("AI summary generated.", file=sys.stderr)
    return summary, id_map


def _ai_sections(blocks: list, ai_summary: dict, both: set, a_only: set, b_only: set,
                 all_failures: dict, id_map: dict):
    groups = [
        (f"🔴 Failing in BOTH {ENV_A} and {ENV_B}", both, ai_summary.get("both", {})),
        (f"🟠 Failing in {ENV_A} only", a_only, ai_summary.get("a_only", {})),
        (f"🟡 Failing in {ENV_B} only", b_only, ai_summary.get("b_only", {})),
    ]
    for title, items, group_data in groups:
        if not items:
            continue
        summary = group_data.get("summary", "")
        tests = group_data.get("tests", [])
        lines = [f"*{title} ({len(items)})*"]
        if summary:
            lines.append(f"_{summary}_")
        for n, t in enumerate(tests[:15], start=1):
            if not isinstance(t, dict):
                continue
            test_id = t.get("id")
            test_key = id_map.get(test_id, "")
            info = all_failures.get(test_key, {})
            label = test_label(test_key, info)

            test_lines = [f"{n}. *{label}*"]

            error_steps = info.get("error_steps", [])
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
            if projected > 2800 and lines:
                flush_section(blocks, lines)
                lines = []
            lines.extend(test_lines)

        if len(tests) > 15:
            lines.append(f"… and {len(tests) - 15} more")
        flush_section(blocks, lines)


def build_slack_message(a_failures: dict, b_failures: dict,
                        a_pipeline: dict, b_pipeline: dict,
                        a_failed_jobs: list[dict], b_failed_jobs: list[dict],
                        ai_summary: dict | None = None,
                        ai_id_map: dict | None = None):
    a_set = set(a_failures.keys())
    b_set = set(b_failures.keys())

    both = a_set & b_set
    a_only = a_set - b_set
    b_only = b_set - a_set

    date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    title_suffix = " (AI)" if ai_summary else ""
    blocks = [
        {"type": "header", "text": {"type": "plain_text", "text": f"Nightly Playwright Report — {date_str}{title_suffix}"}},
        {"type": "section", "text": {"type": "mrkdwn", "text":
            f"*{ENV_A} pipeline:* <{a_pipeline['web_url']}|#{a_pipeline['id']}>  |  "
            f"*{ENV_B} pipeline:* <{b_pipeline['web_url']}|#{b_pipeline['id']}>"
        }},
        {"type": "section", "text": {"type": "mrkdwn", "text":
            _env_summary(ENV_A, a_failures, a_failed_jobs) + "\n\n"
            + _env_summary(ENV_B, b_failures, b_failed_jobs) + "\n\n"
            + _common_summary(both, a_failures, a_failed_jobs, b_failed_jobs)
        }},
        {"type": "divider"},
    ]

    if ai_summary:
        all_failures = {**a_failures, **b_failures}
        _ai_sections(blocks, ai_summary, both, a_only, b_only, all_failures, ai_id_map or {})
    else:
        def section(title, items, source_map):
            if not items:
                return
            lines = [f"*{title} ({len(items)})*"]
            for n, name in enumerate(sorted(items), start=1):
                info = source_map.get(name, {})
                label = test_label(name, info)

                test_lines = [f"{n}. *{label}*"]

                error_steps = info.get("error_steps", [])
                if error_steps:
                    test_lines.append("     _Steps:_")
                    indent = "          "
                    bullets = ["•", "◦", "▪", "‣"]
                    for depth, step in enumerate(error_steps):
                        bullet = bullets[min(depth, len(bullets) - 1)]
                        test_lines.append(f"{indent}{bullet} {step}")
                        indent += "     "

                err = info.get("error", "")
                if err:
                    err_short = (err[:160] + "…") if len(err) > 160 else err
                    test_lines.append(f"     _Error:_")
                    test_lines.append(f"          `{err_short}`")

                projected = len("\n".join(lines)) + len("\n".join(test_lines)) + 1
                if projected > 2800 and lines:
                    flush_section(blocks, lines)
                    lines = []
                lines.extend(test_lines)

                if n >= 15:
                    remaining = len(items) - 15
                    if remaining > 0:
                        lines.append(f"… and {remaining} more")
                    break
            flush_section(blocks, lines)

        section(f"🔴 Failing in BOTH {ENV_A} and {ENV_B}", both, b_failures)
        section(f"🟠 Failing in {ENV_A} only", a_only, a_failures)
        section(f"🟡 Failing in {ENV_B} only", b_only, b_failures)

    if not (both or a_only or b_only):
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": f"✅ No failures in {ENV_A} or {ENV_B} environment."}})

    return {"blocks": blocks}


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    global AI_MODE
    if not DRY_RUN and not SLACK_WEBHOOK_URL:
        print("ERROR: SLACK_WEBHOOK_URL is not set (or pass --dry-run to test without Slack)", file=sys.stderr)
        sys.exit(1)

    if AI_MODE and not check_ollama_available():
        AI_MODE = False

    a_pipeline, b_pipeline = find_latest_pipelines()

    if not a_pipeline or not b_pipeline:
        print(f"ERROR: could not find the latest successful {ENV_A} and/or {ENV_B} scheduled pipeline", file=sys.stderr)
        sys.exit(2)

    a_jobs = get_pipeline_jobs(a_pipeline["id"])
    b_jobs = get_pipeline_jobs(b_pipeline["id"])

    a_job_id = get_job_id_by_name(a_jobs, ARTIFACT_JOB_NAME)
    b_job_id = get_job_id_by_name(b_jobs, ARTIFACT_JOB_NAME)

    if not a_job_id or not b_job_id:
        print("ERROR: could not find report job in one of the pipelines", file=sys.stderr)
        sys.exit(3)

    a_html = download_html_report(a_job_id)
    b_html = download_html_report(b_job_id)

    a_failures = extract_failures(a_html)
    b_failures = extract_failures(b_html)

    a_failed_jobs = get_failed_test_jobs(a_jobs)
    b_failed_jobs = get_failed_test_jobs(b_jobs)

    ai_summary, ai_id_map = generate_ai_summary(a_failures, b_failures) if AI_MODE else (None, {})

    payload = build_slack_message(a_failures, b_failures, a_pipeline, b_pipeline,
                                  a_failed_jobs, b_failed_jobs,
                                  ai_summary=ai_summary, ai_id_map=ai_id_map)
    post_to_slack(payload, dry_run=DRY_RUN)
    print("Posted analysis to Slack.")


if __name__ == "__main__":
    main()
