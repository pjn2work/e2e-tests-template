"""
GitLab API helpers: authentication, pipeline jobs, and environment detection.

Shared by the nightly failure comparison, the single-pipeline and the trend analysis scripts.

Configuration (environment variables):
  CI mode — inside GitLab CI (CI_JOB_TOKEN is set), everything is auto-detected:
    CI_JOB_TOKEN, CI_API_V4_URL, CI_PROJECT_ID   (predefined by GitLab)
  Local mode:
    GITLAB_API_TOKEN (or GITLAB_TOKEN)  - personal/project access token with read_api scope (required)
    GITLAB_PROJECT                      - project path ("group/subgroup/project") or numeric ID (required)
    GITLAB_API_URL                      - API base URL (default: https://gitlab.com/api/v4;
                                          self-managed: https://gitlab.example.com/api/v4)
  Both modes:
    PIPELINE_REF       - only consider pipelines of this git ref (default: any)
    ARTIFACT_JOB_NAME  - job holding the merged HTML report (default: publish-report)
    DEFAULT_ENV        - ENV assumed when a pipeline's ENV cannot be detected (default: QA)
"""

import os
import re
import sys
import urllib.parse
import requests

# ---------------------------------------------------------------------------
# Auth — auto-detect CI vs local mode
# ---------------------------------------------------------------------------
CI_JOB_TOKEN = os.environ.get("CI_JOB_TOKEN")
IS_CI = bool(CI_JOB_TOKEN)

if IS_CI:
    GITLAB_API_URL = os.environ["CI_API_V4_URL"]
    PROJECT_ID_ENCODED = os.environ["CI_PROJECT_ID"]
    HEADERS = {"JOB-TOKEN": CI_JOB_TOKEN}
else:
    GITLAB_API_URL = os.environ.get("GITLAB_API_URL", "https://gitlab.com/api/v4").rstrip("/")
    GITLAB_PROJECT = os.environ.get("GITLAB_PROJECT", "")
    if not GITLAB_PROJECT:
        sys.exit('ERROR: set GITLAB_PROJECT to the project path ("group/project") or numeric ID')
    PROJECT_ID_ENCODED = urllib.parse.quote(GITLAB_PROJECT, safe="")
    GITLAB_API_TOKEN = os.environ.get("GITLAB_API_TOKEN") or os.environ.get("GITLAB_TOKEN")
    if not GITLAB_API_TOKEN:
        sys.exit("ERROR: set GITLAB_API_TOKEN (or GITLAB_TOKEN) in the environment")
    HEADERS = {"PRIVATE-TOKEN": GITLAB_API_TOKEN}

PIPELINE_REF = os.environ.get("PIPELINE_REF", "")
ARTIFACT_JOB_NAME = os.environ.get("ARTIFACT_JOB_NAME", "publish-report")

DEFAULT_ENV_VALUE = os.environ.get("DEFAULT_ENV", "QA").upper()

# Test jobs live in stages named test-* (test-critical-high, test-medium-low, test-release, test-visual)
TEST_STAGE_PREFIX = os.environ.get("TEST_STAGE_PREFIX", "test-")


def print_auth_mode(debug: bool):
    if not debug:
        return
    if IS_CI:
        print("DEBUG: running in CI mode (CI_JOB_TOKEN)", file=sys.stderr)
    else:
        print("DEBUG: running in local mode (PRIVATE-TOKEN)", file=sys.stderr)


# ---------------------------------------------------------------------------
# Pipeline & job helpers
# ---------------------------------------------------------------------------
def get_env_from_pipeline_variables(pipeline_id: int, debug: bool = False) -> str | None:
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipelines/{pipeline_id}/variables"
    resp = requests.get(url, headers=HEADERS, timeout=30)
    if resp.status_code != 200:
        if debug:
            print(f"DEBUG: could not fetch variables for pipeline {pipeline_id}: {resp.status_code}",
                  file=sys.stderr)
        return None
    for var in resp.json():
        if var["key"] == "ENV":
            return var["value"].upper()
    return None


def get_env_from_job_trace(pipeline_id: int, debug: bool = False) -> str:
    jobs = get_pipeline_jobs(pipeline_id)
    test_jobs = [j for j in jobs if j["stage"].startswith(TEST_STAGE_PREFIX) and j["status"] != "created"]
    if not test_jobs:
        return DEFAULT_ENV_VALUE
    job_id = test_jobs[0]["id"]
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/jobs/{job_id}/trace"
    resp = requests.get(url, headers=HEADERS, timeout=30)
    if resp.status_code != 200:
        if debug:
            print(f"DEBUG: could not fetch trace for job {job_id}: {resp.status_code}",
                  file=sys.stderr)
        return DEFAULT_ENV_VALUE
    match = re.search(r"^ENV:\s+(\S+)", resp.text, re.MULTILINE)
    return match.group(1).upper() if match else DEFAULT_ENV_VALUE


def get_pipeline_jobs(pipeline_id: int, include_retried: bool = False) -> list[dict]:
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/pipelines/{pipeline_id}/jobs"
    params: dict = {"per_page": 100, "page": 1}
    if include_retried:
        params["include_retried"] = "true"
    jobs: list[dict] = []
    while True:
        resp = requests.get(url, headers=HEADERS, params=params, timeout=30)
        resp.raise_for_status()
        jobs.extend(resp.json())
        next_page = resp.headers.get("X-Next-Page")
        if not next_page:
            return jobs
        params["page"] = int(next_page)


def get_job_id_by_name(jobs: list[dict], job_name: str):
    for job in jobs:
        if job["name"] == job_name:
            return job["id"]
    return None


def get_failed_test_jobs(jobs: list[dict]) -> list[dict]:
    return [
        {"name": job["name"], "stage": job["stage"]}
        for job in jobs
        if job["status"] == "failed" and job["stage"].startswith(TEST_STAGE_PREFIX)
    ]


def download_job_artifact_file(job_id: int, artifact_path: str) -> bytes | None:
    url = f"{GITLAB_API_URL}/projects/{PROJECT_ID_ENCODED}/jobs/{job_id}/artifacts/{artifact_path}"
    resp = requests.get(url, headers=HEADERS, timeout=30)
    if resp.status_code == 404:
        return None
    resp.raise_for_status()
    return resp.content
