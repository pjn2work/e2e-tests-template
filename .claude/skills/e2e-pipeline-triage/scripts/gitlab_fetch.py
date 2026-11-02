#!/usr/bin/env python3
"""Fetch the failed E2E test jobs of this repo's GitLab pipeline and their Playwright reports.

Usage:
    python3 -I gitlab_fetch.py <URL> <OUT_DIR> [--project GROUP/PROJECT] [--latest-only]
                               [--job NAME_OR_ID ...] [--list-only]

<URL> can be a pipeline, job, or merge request link of this repo, a Playwright report link served by
GitLab Pages (job artifacts link `https://<group>.<pages-domain>/-/<project>/-/jobs/<id>/...`, or a
link matching GITLAB_PAGES_URL_PATTERN), or a bare pipeline id.

Configuration (environment variables; command-line options win):
    GITLAB_TOKEN (or GITLAB_API_TOKEN)  personal/project access token with the `read_api` scope (required)
    GITLAB_HOST                         GitLab host, default: CI_SERVER_HOST, the host of a GitLab URL,
                                        the host of `git remote get-url origin`, else gitlab.com
    GITLAB_PROJECT_PATH                 this repo's project path (group/project); default: --project,
                                        CI_PROJECT_PATH, the path in a GitLab URL, else parsed from
                                        `git remote get-url origin`
    GITLAB_PAGES_URL_PATTERN            the report URL pattern from CLAUDE.md "Project Specifics", with
                                        `{pipeline_id}` or `{job_id}` placeholders, e.g.
                                        https://my-group.gitlab.io/e2e-tests-acme/{pipeline_id}/
Only pipelines of this repo's project are accepted: a URL of another project is refused, because the
triage reads this repo's code.

For every failed attempt of a test job it writes OUT_DIR/<job-name>-<job-id>/ with:
    job.json        job metadata (name, status, attempt, failure_reason, timing)
    job.log.tail    last lines of the CI log (setup errors, excluded tests, retry info)
    junit.xml       test-results/junit.xml
    blob/           the Playwright blob report: report.jsonl + resources/ (traces, screenshots, videos)
and OUT_DIR/index.json with the pipeline summary. Only the blob report, junit and ci-stats are kept
from each artifacts archive; the archive itself is deleted after extraction.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile

# Set in main() once the host and project are resolved
API = None
PROJECT = None
PROJECT_ENC = None
KEEP_PREFIXES = ('blob-report/', 'test-results/junit.xml', 'ci-stats/')
LOG_TAIL_LINES = 150
TOKEN = os.environ.get('GITLAB_TOKEN') or os.environ.get('GITLAB_API_TOKEN')
# src/pom/constants.ts prints "  ENV:        QA" / "  BASE_URL:   https://…" at the start of every run
RUN_CONFIG_KEYS = ('ENV', 'BASE_URL')
ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07')
# GitLab prefixes each job log line with a timestamp and stream marker, e.g. "2026-10-30T02:44:40.16Z 00O+ "
LOG_PREFIX = re.compile(r'^\S+Z \d+[OE]\+? ?')


def die(msg):
    print(f'ERROR: {msg}', file=sys.stderr)
    sys.exit(1)


def api_open(path):
    """Opens a GitLab API response; the caller closes it (use it in a `with`)."""
    req = urllib.request.Request(f'{API}/projects/{PROJECT_ENC}{path}', headers={'PRIVATE-TOKEN': TOKEN})
    return urllib.request.urlopen(req, timeout=120)


def api(path):
    with api_open(path) as r:
        return json.load(r)


def api_pages(path):
    items, page = [], 1
    sep = '&' if '?' in path else '?'
    while True:
        batch = api(f'{path}{sep}per_page=100&page={page}')
        items += batch
        if len(batch) < 100:
            return items
        page += 1


def git_remote():
    """Returns (host, project_path) parsed from `git remote get-url origin`, or (None, None)."""
    try:
        url = subprocess.run(['git', 'remote', 'get-url', 'origin'], capture_output=True, text=True,
                             timeout=10, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None, None
    # git@host:group/project.git | ssh://git@host[:port]/group/project.git | https://host/group/project.git
    m = re.match(r'^[\w.-]+@([^:/]+):(.+?)(?:\.git)?/?$', url) or \
        re.match(r'^\w+://(?:[^@/]+@)?([^:/]+)(?::\d+)?/(.+?)(?:\.git)?/?$', url)
    return (m.group(1), m.group(2)) if m else (None, None)


def pages_pattern_regex(pattern):
    """GITLAB_PAGES_URL_PATTERN → regex with named groups for {pipeline_id} / {job_id}."""
    rx = re.escape(pattern.split('://', 1)[-1].rstrip('/'))
    rx = rx.replace(re.escape('{pipeline_id}'), r'(?P<pipeline>\d+)').replace(re.escape('{job_id}'), r'(?P<job>\d+)')
    return re.compile(r'^(?:https?://)?' + rx)


def parse_url(url):
    """Returns (kind, id, test_id, url_host, url_project) — kind is pipeline | job | mr.

    url_host / url_project are None when the URL doesn't name them (bare id, custom Pages pattern).
    """
    test_id = None
    m = re.search(r'testId=([\w-]+)', url)
    if m:
        test_id = m.group(1)
    if re.fullmatch(r'\d+', url.strip()):
        return 'pipeline', int(url), test_id, None, None

    pattern = os.environ.get('GITLAB_PAGES_URL_PATTERN', '').strip()
    if pattern and ('{pipeline_id}' in pattern or '{job_id}' in pattern):
        m = pages_pattern_regex(pattern).match(url.strip())
        if m:
            groups = m.groupdict()
            if groups.get('job'):
                return 'job', int(groups['job']), test_id, None, None
            return 'pipeline', int(groups['pipeline']), test_id, None, None

    parsed = urllib.parse.urlparse(url)
    host, path = parsed.netloc, parsed.path
    url_host = url_project = None
    if path.startswith('/-/'):
        # GitLab Pages artifacts link: https://<group>.<pages-domain>/-/<subgroups/project>/-/jobs/<id>/artifacts/…
        m = re.match(r'^/-/(.+?)/-/', path)
        if m and host:
            url_project = f"{host.split('.')[0]}/{m.group(1)}"
    else:
        # GitLab UI link: https://<host>/<group/project>/-/pipelines/<id>
        m = re.match(r'^/(.+?)/-/', path)
        if m:
            url_host, url_project = host, m.group(1)

    for kind, pattern in (('job', r'/-/jobs/(\d+)'), ('pipeline', r'/-/pipelines/(\d+)'),
                          ('mr', r'/-/merge_requests/(\d+)')):
        m = re.search(pattern, path)
        if m:
            return kind, int(m.group(1)), test_id, url_host, url_project
    die(f'Could not find a pipeline, job or merge request id in: {url}\n'
        '  For a GitLab Pages report link, set GITLAB_PAGES_URL_PATTERN (see CLAUDE.md "Project Specifics"),\n'
        '  or pass the pipeline/job link instead.')


def resolve_target(args, url_host, url_project):
    """Sets API / PROJECT / PROJECT_ENC from options, env, the URL and the git remote."""
    global API, PROJECT, PROJECT_ENC
    remote_host, remote_project = git_remote()
    repo_project = (args.project or os.environ.get('GITLAB_PROJECT_PATH') or os.environ.get('CI_PROJECT_PATH')
                    or remote_project)
    if repo_project and url_project and repo_project.lower() != url_project.lower():
        die(f'The link is for project "{url_project}", but this repo is "{repo_project}". Only this repo\'s '
            'pipelines are supported (pass --project to change which project counts as this repo).')
    PROJECT = (repo_project or url_project or '').strip('/')
    if not PROJECT:
        die('Could not tell the GitLab project path. Pass --project GROUP/PROJECT or set GITLAB_PROJECT_PATH '
            '(the "GitLab project path" in CLAUDE.md "Project Specifics").')
    host = (os.environ.get('GITLAB_HOST') or os.environ.get('CI_SERVER_HOST') or url_host or remote_host
            or 'gitlab.com')
    host = re.sub(r'^https?://', '', host).rstrip('/')
    API = os.environ.get('CI_API_V4_URL') or f'https://{host}/api/v4'
    PROJECT_ENC = urllib.parse.quote(PROJECT, safe='')


def safe_extract(zf, member, dest_root):
    """Extracts one zip member under dest_root, refusing paths that escape it."""
    target = os.path.realpath(os.path.join(dest_root, member))
    if not target.startswith(os.path.realpath(dest_root) + os.sep):
        print(f'  ! skipping suspicious path in archive: {member}')
        return None
    if member.endswith('/'):
        os.makedirs(target, exist_ok=True)
        return None
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with zf.open(member) as src, open(target, 'wb') as dst:
        shutil.copyfileobj(src, dst)
    return target


def download_artifacts(job_id, job_dir):
    archive = os.path.join(job_dir, 'artifacts.zip')
    try:
        with api_open(f'/jobs/{job_id}/artifacts') as r, open(archive, 'wb') as f:
            shutil.copyfileobj(r, f)
    except urllib.error.HTTPError as e:
        print(f'  ! no artifacts (HTTP {e.code}) — check job.log.tail for why the job failed')
        return False
    with zipfile.ZipFile(archive) as zf:
        for member in zf.namelist():
            if member.startswith(KEEP_PREFIXES):
                safe_extract(zf, member, job_dir)
    os.remove(archive)

    junit = os.path.join(job_dir, 'test-results', 'junit.xml')
    if os.path.exists(junit):
        shutil.move(junit, os.path.join(job_dir, 'junit.xml'))
        shutil.rmtree(os.path.join(job_dir, 'test-results'), ignore_errors=True)

    blob_dir = os.path.join(job_dir, 'blob-report')
    blobs = [f for f in os.listdir(blob_dir) if f.endswith('.zip')] if os.path.isdir(blob_dir) else []
    if not blobs:
        print('  ! no blob report in the artifacts (tests may not have started)')
        return True
    for i, name in enumerate(sorted(blobs)):
        dest = os.path.join(job_dir, 'blob' if i == 0 else f'blob{i}')
        os.makedirs(dest, exist_ok=True)
        with zipfile.ZipFile(os.path.join(blob_dir, name)) as zf:
            for member in zf.namelist():
                safe_extract(zf, member, dest)
    shutil.rmtree(blob_dir, ignore_errors=True)
    return True


def save_log_tail(job_id, job_dir):
    """Saves the end of the job log and returns the run config (ENV, BASE_URL) it printed."""
    try:
        with api_open(f'/jobs/{job_id}/trace') as r:
            text = r.read().decode('utf-8', errors='replace')
    except urllib.error.HTTPError as e:
        text = f'(could not fetch job log: HTTP {e.code})'
    lines = [LOG_PREFIX.sub('', l) for l in ANSI.sub('', text).replace('\r', '').splitlines()]
    lines = [l for l in lines if not l.startswith(('section_start:', 'section_end:'))]
    with open(os.path.join(job_dir, 'job.log.tail'), 'w') as f:
        f.write('\n'.join(lines[-LOG_TAIL_LINES:]) + '\n')
    config = {}
    for key in RUN_CONFIG_KEYS:
        m = re.search(rf'^\s*{key}:\s+(\S+)', '\n'.join(lines), re.MULTILINE)
        if m:
            config[key] = m.group(1)
    return config


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('url', help='pipeline / job / MR / report link, or a bare pipeline id')
    p.add_argument('out_dir')
    p.add_argument('--project', help="this repo's GitLab project path (group/project)")
    p.add_argument('--latest-only', action='store_true', help='only the latest failed attempt of each job')
    p.add_argument('--job', action='append', default=[], help='limit to these job names or ids')
    p.add_argument('--list-only', action='store_true', help='print the job summary, download nothing')
    args = p.parse_args()

    if not TOKEN:
        die('GITLAB_TOKEN (or GITLAB_API_TOKEN) is not set. Create a token with the `read_api` scope and '
            '`export GITLAB_TOKEN=...` (e.g. in your shell profile), then retry.')

    kind, ident, test_id, url_host, url_project = parse_url(args.url)
    resolve_target(args, url_host, url_project)
    print(f'GitLab project {PROJECT} ({API})')
    focus_job = None
    if kind == 'mr':
        mr = api(f'/merge_requests/{ident}')
        pipeline = mr.get('head_pipeline') or {}
        if not pipeline:
            die(f'MR !{ident} has no pipeline.')
        pipeline_id = pipeline['id']
    elif kind == 'job':
        focus_job = api(f'/jobs/{ident}')
        pipeline_id = focus_job['pipeline']['id']
    else:
        pipeline_id = ident

    pipeline = api(f'/pipelines/{pipeline_id}')
    try:
        variables = {v['key']: v['value'] for v in api(f'/pipelines/{pipeline_id}/variables')}
    except urllib.error.HTTPError:
        variables = {}

    jobs = sorted(api_pages(f'/pipelines/{pipeline_id}/jobs?include_retried=true'), key=lambda j: j['id'])
    by_name = {}
    for j in jobs:
        by_name.setdefault(j['name'], []).append(j)

    print(f"Pipeline #{pipeline_id}  {pipeline['status'].upper()}  ref={pipeline['ref']}  "
          f"sha={pipeline['sha'][:8]}  source={pipeline.get('source')}  created={pipeline['created_at']}")
    print(f"  {pipeline['web_url']}")
    if variables:
        print('  variables: ' + ', '.join(f'{k}={v}' for k, v in sorted(variables.items())))
    if test_id:
        print(f'  report link points at testId={test_id}')
    print()

    wanted = set(args.job)
    if focus_job and not wanted:
        wanted = {focus_job['name']}

    selected = []
    print(f"{'JOB':38} {'STAGE':18} ATTEMPTS (oldest → newest)")
    for name, attempts in by_name.items():
        statuses = [a['status'] for a in attempts]
        if all(s in ('success', 'skipped', 'manual', 'created') for s in statuses) and name not in wanted:
            continue
        flaky = 'failed' in statuses and statuses[-1] == 'success'
        marks = ' → '.join(f"{a['status']}#{a['id']}" for a in attempts)
        print(f"{name:38} {attempts[0]['stage']:18} {marks}{'   [FLAKY: passed on job retry]' if flaky else ''}")
        if wanted and name not in wanted and not {str(a['id']) for a in attempts} & wanted:
            continue
        failed = [a for a in attempts if a['status'] == 'failed']
        selected += failed[-1:] if args.latest_only else failed
    print()

    index = {'pipeline': {k: pipeline.get(k) for k in ('id', 'status', 'ref', 'sha', 'source', 'created_at', 'web_url')},
             'variables': variables, 'test_id': test_id, 'jobs': []}

    if args.list_only or not selected:
        if not selected:
            print('No failed jobs to download.')
    else:
        os.makedirs(args.out_dir, exist_ok=True)
        for j in selected:
            job_dir = os.path.join(args.out_dir, f"{j['name']}-{j['id']}")
            os.makedirs(job_dir, exist_ok=True)
            print(f"Fetching {j['name']} #{j['id']} ({j.get('failure_reason')}, {round(j.get('duration') or 0)}s) …")
            meta = {k: j.get(k) for k in ('id', 'name', 'stage', 'status', 'failure_reason', 'started_at',
                                         'finished_at', 'duration', 'web_url', 'retried')}
            meta['run_config'] = save_log_tail(j['id'], job_dir)
            if meta['run_config']:
                print('  ' + '  '.join(f'{k}={v}' for k, v in meta['run_config'].items()))
            with open(os.path.join(job_dir, 'job.json'), 'w') as f:
                json.dump(meta, f, indent=2)
            download_artifacts(j['id'], job_dir)
            meta['dir'] = job_dir
            index['jobs'].append(meta)
            print(f'  → {job_dir}')

    if not args.list_only:
        os.makedirs(args.out_dir, exist_ok=True)
        with open(os.path.join(args.out_dir, 'index.json'), 'w') as f:
            json.dump(index, f, indent=2)


if __name__ == '__main__':
    main()
