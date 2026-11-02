#!/usr/bin/env python3
"""Summarize the Playwright blob report(s) of downloaded job folders.

Usage:
    python3 -I report_summary.py <JOB_DIR> [<JOB_DIR> ...] [--test-id ID]

For every test that failed, timed out, or only passed on a retry, prints each attempt with its
status, duration, start time, the failing step path, the cleaned error and the paths of its trace,
screenshot and error-context. Then compares each test's failed attempts across Playwright retries
AND job retries (all JOB_DIRs): failing at the same step with the same error every time points to a
deterministic cause; different failure points point to timing, slowness, environment, or one
attempt breaking the next. Last, prints every `Warning` attachment containing "[cleanup]" across
ALL tests (passed ones included): runCleanup never fails a test, so these warnings are the only
trace of a teardown that didn't delete what the test created.
"""
import argparse
import base64
import datetime
import glob
import json
import os
import re

ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]')
STEP_CATEGORIES = ('test.step', 'expect', 'pw:api', 'hook')
MAX_ERROR_LINES = 14


def clean(text):
    return ANSI.sub('', text or '')


def iso(ms):
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).strftime('%H:%M:%S') if ms else '?'


def walk_suites(suites, path, tests):
    for s in suites:
        title = s.get('title') or ''
        sub_path = path + ([title] if title else [])
        for entry in s.get('entries') or []:
            if 'testId' in entry:
                loc = entry.get('location') or {}
                tests[entry['testId']] = {
                    'title': ' › '.join(sub_path[1:] + [entry['title']]),
                    'file': sub_path[0] if sub_path else '',
                    'line': loc.get('line'),
                    'tags': entry.get('tags') or [],
                }
            else:
                walk_suites([entry], sub_path, tests)
        walk_suites(s.get('suites') or [], sub_path, tests)


def parse_report(path):
    tests, results, steps, attachments, stdio = {}, {}, {}, {}, []
    for line in open(path):
        e = json.loads(line)
        m, p = e['method'], e.get('params') or {}
        if m == 'onProject':
            walk_suites(p['project'].get('suites') or [], [], tests)
        elif m == 'onTestBegin':
            r = p['result']
            results[r['id']] = {'testId': p['testId'], 'retry': r.get('retry', 0), 'start': r.get('startTime')}
        elif m == 'onTestEnd':
            r = p['result']
            results.setdefault(r['id'], {'testId': p['test']['testId'], 'retry': 0, 'start': None})
            results[r['id']].update(status=r['status'], duration=r.get('duration', 0), errors=r.get('errors') or [],
                                    expected=p['test'].get('expectedStatus', 'passed'),
                                    timeout=p['test'].get('timeout'))
        elif m == 'onStepBegin':
            s = p['step']
            steps[s['id']] = {'resultId': p['resultId'], 'title': s['title'], 'category': s.get('category'),
                              'parent': s.get('parentStepId'), 'start': s.get('startTime')}
        elif m == 'onStepEnd':
            s = p['step']
            if s['id'] in steps:
                steps[s['id']].update(duration=s.get('duration'), error=s.get('error'))
        elif m == 'onAttach':
            attachments.setdefault(p['resultId'], []).extend(p.get('attachments') or [])
        elif m == 'onStdIO':
            data = p.get('data', '')
            if p.get('isBase64'):
                data = base64.b64decode(data).decode('utf-8', errors='replace')
            stdio.extend(l for l in clean(data).splitlines() if '[cleanup]' in l or 'stale' in l.lower())
    return tests, results, steps, attachments, stdio


def failing_chain(result_id, steps):
    """Deepest errored step of a result and its meaningful parents, outermost first: [(title, seconds)]."""
    errored = [sid for sid, s in steps.items() if s['resultId'] == result_id and s.get('error')]
    if not errored:
        return []
    def depth(sid):
        d = 0
        while steps.get(sid, {}).get('parent'):
            sid, d = steps[sid]['parent'], d + 1
        return d
    leaf = max(errored, key=depth)
    chain, sid = [], leaf
    while sid in steps:
        s = steps[sid]
        if s['category'] in STEP_CATEGORIES or sid == leaf:
            chain.append((s['title'], (s.get('duration') or 0) / 1000))
        sid = s.get('parent')
    return list(reversed(chain))


def normalize(text):
    """Drops what changes between attempts (ids, numbers) so the same failure compares equal."""
    text = re.sub(r'\b(?=\w*\d)(?=\w*[A-Za-z])\w{10,}\b', '<id>', text)
    return re.sub(r'\d+(\.\d+)?', 'N', text)


def error_signature(errors):
    """First line of the most specific error ("Test timeout of N exceeded" only says the budget ran out)."""
    lines = [clean(e.get('message') or '').strip().splitlines()[0] for e in errors if (e.get('message') or '').strip()]
    specific = [l for l in lines if not l.startswith('Test timeout of')]
    return normalize((specific or lines or [''])[0])[:160]


def format_error(err):
    msg = clean(err.get('message') or err.get('value') or '')
    lines = [l for l in msg.splitlines() if l.strip()][:MAX_ERROR_LINES]
    stack = clean(err.get('stack') or '')
    where = next((l.strip() for l in stack.splitlines()
                  if l.strip().startswith('at ') and '/src/' in l and 'node_modules' not in l), None)
    if where:
        lines.append(where)
    return lines


def print_comparison(attempts):
    """Lines up every attempt of each test (Playwright retries and job retries) in time order."""
    print('### Attempts compared (Playwright retries + job retries, oldest first)')
    if not attempts:
        print('  no failed tests\n')
        return
    for info in attempts.values():
        t, runs = info['test'], sorted(info['runs'], key=lambda r: r['start'])
        failed = [r for r in runs if r['status'] not in (info['expected'], 'skipped')]
        passed = len(runs) - len(failed)
        print(f"\n== {t['file']}:{t['line']} › {t['title']}")
        for r in runs:
            print(f"  {iso(r['start'])}  {r['job']:32} retry#{r['retry']}  {r['status']:9} {r['step']}")
            if r['status'] not in (info['expected'], 'skipped'):
                print(f"  {'':10}{'':32}           ↳ {r['error']}")
        if len(failed) < 2:
            verdict = 'only one failed attempt — nothing to compare'
        elif len({(r['step_sig'], r['error']) for r in failed}) == 1:
            verdict = (f'SAME failure point in all {len(failed)} failed attempts → deterministic: likely a real bug, '
                       'a frontend change, or bad data that stays (leftovers)')
        elif len({r['step_sig'] for r in failed}) == 1:
            verdict = (f'same step, different errors in {len(failed)} failed attempts → look at what differs '
                       '(timing vs. data vs. page state)')
        else:
            verdict = (f'DIFFERENT failure points in {len(failed)} failed attempts → timing, backend slowness, '
                       'environment, or one attempt breaking the next (check leftovers, line up the timelines)')
        if passed:
            verdict += f'; passed {passed}× → FLAKY'
        print(f'  ⇒ {verdict}')
    print()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('job_dirs', nargs='+')
    ap.add_argument('--test-id', help='only this Playwright testId (from a report link)')
    args = ap.parse_args()

    cleanup_warnings, attempts = [], {}
    for job_dir in args.job_dirs:
        reports = sorted(glob.glob(os.path.join(job_dir, 'blob*', 'report.jsonl')))
        if not reports:
            print(f'### {job_dir}: no blob report — read {os.path.join(job_dir, "job.log.tail")}\n')
            continue
        for report in reports:
            base = os.path.dirname(report)
            tests, results, steps, attachments, stdio = parse_report(report)
            job_label = os.path.basename(os.path.normpath(job_dir))
            print(f'### {job_label}  ({report})')

            by_test = {}
            for rid, r in results.items():
                by_test.setdefault(r['testId'], []).append((rid, r))

            shown = 0
            for test_id, rs in by_test.items():
                if args.test_id and test_id != args.test_id:
                    continue
                rs.sort(key=lambda x: x[1]['retry'])
                statuses = [r.get('status') for _, r in rs]
                expected = rs[0][1].get('expected', 'passed')
                if all(s in (expected, 'skipped') for s in statuses):
                    continue
                outcome = 'FLAKY (passed on retry)' if statuses[-1] == expected else 'FAILED'
                t = tests.get(test_id, {'title': test_id, 'file': '?', 'line': None, 'tags': []})
                for rid, r in rs:
                    chain = failing_chain(rid, steps)
                    attempts.setdefault(test_id, {'test': t, 'expected': expected, 'runs': []})['runs'].append({
                        'job': job_label, 'retry': r['retry'], 'start': r.get('start') or 0, 'status': r.get('status'),
                        'step': ' › '.join(title for title, _ in chain) or '(no failed step)',
                        'step_sig': normalize(' › '.join(title for title, _ in chain)),
                        'error': error_signature(r.get('errors', [])),
                    })
                tags = ' '.join(x for x in t['tags'] if x.startswith(('@tid', '@level', '@fg', '@smoke', '@release', '@slow', '@type')))
                print(f"\n== {outcome}: {t['file']}:{t['line']} › {t['title']}  {tags}")
                print(f'   testId={test_id}  timeout={rs[0][1].get("timeout")}ms')
                for rid, r in rs:
                    print(f"  -- attempt retry#{r['retry']}: {r.get('status')}  {r.get('duration', 0) / 1000:.1f}s  "
                          f"started {iso(r.get('start'))} UTC")
                    chain = failing_chain(rid, steps)
                    if chain:
                        print('     failing step: ' + ' › '.join(f'{title} ({sec:.1f}s)' for title, sec in chain))
                    for err in r.get('errors', [])[:2]:
                        for line in format_error(err):
                            print(f'     | {line}')
                    files = {(a['name'], a['path']) for a in attachments.get(rid, [])
                             if a.get('path') and a['name'] in ('trace', 'screenshot', 'error-context')}
                    for name, rel_path in sorted(files):
                        print(f'     {name:13}: {os.path.join(base, rel_path)}')
                shown += 1
            if not shown:
                print('  (no failed or flaky tests in this report)')

            for rid, atts in attachments.items():
                for a in atts:
                    if a.get('name') == 'Warning' and a.get('base64'):
                        body = base64.b64decode(a['base64']).decode('utf-8', errors='replace')
                        if '[cleanup]' in body:
                            r = results.get(rid, {})
                            t = tests.get(r.get('testId'), {}).get('title', r.get('testId'))
                            cleanup_warnings.append(f"{t} (retry#{r.get('retry')}, {r.get('status')}): {body.strip()}")
            cleanup_warnings += [f'stdout: {l}' for l in stdio]
            print()

    print_comparison(attempts)
    print('### Cleanup warnings (all tests, including passed)')
    if cleanup_warnings:
        for w in dict.fromkeys(cleanup_warnings):
            print(f'  - {w}')
    else:
        print('  none reported (stale-object deletions are only logged in CI with VERBOSE=true)')


if __name__ == '__main__':
    main()
