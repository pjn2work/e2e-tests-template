"""
Playwright HTML report download and failure extraction.

Parses Playwright's self-contained HTML reporter format, which embeds all
test data as a base64-encoded zip inside a <script id="playwrightReportBase64">
tag. That inner zip contains:
  - report.json       -> list of files/tests with outcome
  - <fileId>.json     -> full step-by-step results including error messages
"""

import os
import re
import json
import base64
import zipfile
import io
import requests

from .gitlab_api import (
    GITLAB_API_URL, PROJECT_ID_ENCODED, HEADERS,
    download_job_artifact_file,
)

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

ARTIFACT_PATH_IN_ZIP = os.environ.get("ARTIFACT_PATH_IN_ZIP", "playwright-report/index.html")


def download_html_report(job_id: int) -> str:
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/jobs/{job_id}/artifacts"
    resp = requests.get(url, headers=HEADERS, timeout=60)
    resp.raise_for_status()
    with zipfile.ZipFile(io.BytesIO(resp.content)) as z:
        with z.open(ARTIFACT_PATH_IN_ZIP) as f:
            return f.read().decode("utf-8")


def download_html_report_fast(job_id: int) -> str:
    """Download only the HTML report file (not the full artifact zip).

    Uses the per-file artifact endpoint which is much faster for test jobs
    whose artifacts include large trace/video files alongside the report.
    Falls back to the full-zip download if the per-file endpoint fails
    (missing file, HTTP error, or transport error such as a timeout).
    """
    try:
        content = download_job_artifact_file(job_id, ARTIFACT_PATH_IN_ZIP)
        if content is not None:
            return content.decode("utf-8")
    except requests.RequestException:
        pass
    return download_html_report(job_id)


def _extract_inner_zip(html: str) -> zipfile.ZipFile:
    match = re.search(r'id="playwrightReportBase64"[^>]*>([^<]+)<', html)
    if not match:
        raise ValueError("Could not find embedded report data in playwright-report/index.html")
    data = match.group(1)
    if data.startswith("data:"):
        data = data.split(",", 1)[1]
    return zipfile.ZipFile(io.BytesIO(base64.b64decode(data)))


def _find_error_step_path(steps: list, spec_basename: str,
                          path: list | None = None,
                          spec_line: int | None = None) -> tuple[list[str], int | None]:
    if path is None:
        path = []
    for step in steps:
        title = step.get("title", "")
        parent_title = path[-1] if path else ""
        if title == parent_title:
            continue
        current = path + [title]
        step_file = step.get("location", {}).get("file", "")
        current_spec_line = spec_line
        if spec_basename in step_file:
            current_spec_line = step.get("location", {}).get("line", spec_line)
        nested_path, nested_line = _find_error_step_path(
            step.get("steps", []), spec_basename, current, current_spec_line)
        if nested_path:
            return nested_path, nested_line
        if step.get("error"):
            return current, current_spec_line
    return [], spec_line


def extract_failures(html: str) -> dict:
    z = _extract_inner_zip(html)
    report = json.loads(z.read("report.json"))
    failures = {}
    for file_entry in report.get("files", []):
        file_id = file_entry["fileId"]
        file_name = file_entry["fileName"]
        failing_tests = [t for t in file_entry.get("tests", []) if t["outcome"] == "unexpected"]
        if not failing_tests:
            continue
        try:
            detail = json.loads(z.read(f"{file_id}.json"))
        except KeyError:
            detail = {"tests": []}
        detail_by_id = {t["testId"]: t for t in detail.get("tests", [])}

        for t in failing_tests:
            title = f"{t['title']} ({file_name})"
            error_msg = ""
            error_steps = []
            error_line = None
            full_test = detail_by_id.get(t["testId"], t)
            for result in full_test.get("results", []):
                for err in result.get("errors", []):
                    if err.get("message"):
                        full_msg = _ANSI_RE.sub("", err["message"])
                        error_msg = full_msg[:300]
                        spec_basename = file_name.rsplit("/", 1)[-1]
                        msg_match = re.search(rf'{re.escape(spec_basename)}:(\d+)', full_msg)
                        if msg_match:
                            error_line = int(msg_match.group(1))
                        break
                if error_msg:
                    spec_basename = file_name.rsplit("/", 1)[-1]
                    error_steps, step_line = _find_error_step_path(
                        result.get("steps", []), spec_basename)
                    if error_line is None:
                        error_line = step_line
                    break

            test_path = t.get("path", [])
            describes = test_path[1:-1] if len(test_path) > 2 else []
            line = error_line or t.get("location", {}).get("line")
            failures[title] = {
                "error": error_msg,
                "file": file_name,
                "line": line,
                "outcome": t["outcome"],
                "tags": t.get("tags", []),
                "describes": describes,
                "error_steps": error_steps,
            }
    return failures
