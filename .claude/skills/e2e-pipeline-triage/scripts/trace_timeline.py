#!/usr/bin/env python3
"""Turn one Playwright trace.zip into a timeline of slow/failed steps and backend requests.

Usage:
    python3 -I trace_timeline.py <TRACE_ZIP> [--out DIR] [--min-step SECONDS] [--frames]

Prints, with times in seconds from the start of the test:
  - steps that took >= --min-step (default 1.5s) or failed, indented by nesting
  - backend requests that were slow (>1s), failed (>=400), never answered, or wrote data
    ([browser] = made by the app, [api-client] = made by the test's own API helpers)
  - a page-load check for the app's own JS/CSS assets
  - browser console errors
With --frames, saves screencast frames (what the page showed) right before each failed step
ended, plus the last frame, into <out>/frames/ — read them instead of watching the video.
"""
import argparse
import datetime
import glob
import json
import os
import re
import shutil
import zipfile
from urllib.parse import urlparse

# Third-party hosts (analytics, chat widgets, error trackers, feature flags) left out of the timeline.
# Add your app's own noise with TRIAGE_NOISE_HOSTS="host-fragment1,host-fragment2".
NOISE_HOSTS = ('intercom', 'google', 'gstatic', 'cloudflareinsights', 'googletagmanager', 'sentry',
               'segment', 'hotjar', 'doubleclick', 'launchdarkly') + tuple(
    h.strip() for h in os.environ.get('TRIAGE_NOISE_HOSTS', '').split(',') if h.strip())
STATIC_EXT = re.compile(r'\.(js|mjs|css|png|jpe?g|gif|svg|ico|woff2?|ttf|map|webp)(\?|$)')
ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]')


def extract(trace_zip, out):
    os.makedirs(out, exist_ok=True)
    root = os.path.realpath(out)
    with zipfile.ZipFile(trace_zip) as zf:
        for member in zf.namelist():
            target = os.path.realpath(os.path.join(out, member))
            if not target.startswith(root + os.sep) or member.endswith('/'):
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(member) as src, open(target, 'wb') as dst:
                shutil.copyfileobj(src, dst)


def load_jsonl(path):
    with open(path) as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('trace_zip')
    ap.add_argument('--out', help='extraction folder (default: <trace_zip>.d)')
    ap.add_argument('--min-step', type=float, default=1.5)
    ap.add_argument('--frames', action='store_true')
    args = ap.parse_args()

    out = args.out or args.trace_zip + '.d'
    extract(args.trace_zip, out)

    # --- steps (test.trace uses a monotonic clock; context-options maps it to wall time)
    befores, afters, wall0, mono0 = {}, {}, None, None
    for e in load_jsonl(os.path.join(out, 'test.trace')):
        if e.get('type') == 'context-options' and wall0 is None:
            wall0, mono0 = e['wallTime'], e['monotonicTime']
        elif e.get('type') == 'before':
            befores[e['callId']] = e
        elif e.get('type') == 'after':
            afters[e['callId']] = e

    def to_wall(mono):
        return wall0 + (mono - mono0)

    t0 = min((to_wall(b['startTime']) for b in befores.values()), default=wall0)

    def rel(wall_ms):
        return (wall_ms - t0) / 1000

    def depth(cid):
        d = 0
        while befores.get(cid, {}).get('parentId') in befores:
            cid, d = befores[cid]['parentId'], d + 1
        return d

    print(f"Test started {datetime.datetime.fromtimestamp(t0 / 1000, datetime.timezone.utc):%Y-%m-%d %H:%M:%S} UTC")
    print(f'\n== STEPS (>= {args.min_step}s or failed)   start  duration')
    failed_ends = []
    for cid, b in sorted(befores.items(), key=lambda kv: kv[1]['startTime']):
        a = afters.get(cid, {})
        end = a.get('endTime')
        dur = (end - b['startTime']) / 1000 if end else None
        err = (a.get('error') or {}).get('message')
        if err:
            failed_ends.append(to_wall(end) if end else None)
        if not err and (dur is None or dur < args.min_step):
            continue
        title = b.get('title') or f"{b.get('class')}.{b.get('method')}"
        dur_s = f'{dur:6.1f}s' if dur is not None else '  open '
        line = f"{rel(to_wall(b['startTime'])):7.1f} {dur_s}  {'  ' * depth(cid)}{title}"
        if err:
            line += f"   ✖ {ANSI.sub('', err).splitlines()[0][:140]}"
        print(line)

    # --- network
    reqs, assets = [], []
    for f in glob.glob(os.path.join(out, '*.network')):
        for e in load_jsonl(f):
            if e.get('type') != 'resource-snapshot':
                continue
            s = e['snapshot']
            u = urlparse(s['request']['url'])
            if any(n in u.netloc for n in NOISE_HOSTS):
                continue
            start = datetime.datetime.fromisoformat(s['startedDateTime'].replace('Z', '+00:00')).timestamp() * 1000
            row = (rel(start), s['time'] / 1000, s['request']['method'], s['response']['status'],
                   '[api-client]' if s.get('_apiRequestRef') else '[browser]',
                   u.netloc + u.path + (f'?{u.query[:90]}' if u.query else ''))
            (assets if STATIC_EXT.search(u.path) else reqs).append(row)

    print('\n== BACKEND REQUESTS (slow >1s, >=400, no response, or writes)   start  duration')
    for r_start, dur, method, status, origin, url in sorted(reqs):
        if dur > 1 or status >= 400 or status <= 0 or method != 'GET':
            st = 'NO RESPONSE (in flight when the test ended, or aborted)' if status <= 0 else status
            print(f'{r_start:7.1f} {dur:6.1f}s  {method:6} {st}  {origin} {url}')

    if assets:
        slow = sorted(assets, key=lambda r: -r[1])[:3]
        worst = slow[0][1]
        verdict = 'SLOW PAGE LOAD — app assets took >5s' if worst > 5 else 'ok'
        print(f'\n== APP ASSETS: {len(assets)} files, slowest {worst:.1f}s → {verdict}')
        if worst > 5:
            for r_start, dur, *_rest, url in slow:
                print(f'{r_start:7.1f} {dur:6.1f}s  {url}')

    # --- console errors and screencast frames (from the context traces)
    console, frames = [], []
    for f in glob.glob(os.path.join(out, '*-trace.trace')):
        for e in load_jsonl(f):
            if e.get('type') == 'console' and e.get('messageType') == 'error':
                text = ANSI.sub('', e.get('text', ''))
                if not any(n in text for n in NOISE_HOSTS):
                    console.append(text[:200])
            elif e.get('type') == 'screencast-frame':
                frames.append((e.get('frameSwapWallTime') or 0, e['file']))
    if console:
        print('\n== BROWSER CONSOLE ERRORS (deduplicated)')
        for c in list(dict.fromkeys(console))[:10]:
            print(f'  - {c}')

    if args.frames and frames:
        frames.sort()
        frames_dir = os.path.join(out, 'frames')
        os.makedirs(frames_dir, exist_ok=True)
        picks = {}
        for label, wall in [('failure', w) for w in failed_ends if w] + [('last', frames[-1][0])]:
            # Frames are only recorded when the page changes: take the latest one at or before `wall`
            frame = ([fr for fr in frames if fr[0] <= wall] or frames[:1])[-1]
            picks.setdefault(frame, label)
        print('\n== FRAMES (read these images; a frame is only recorded when the page changes)')
        for (wall, file), label in picks.items():
            src = os.path.join(out, file)
            dst = os.path.join(frames_dir, f'{label}-{rel(wall):07.1f}s.jpeg')
            if os.path.exists(src) and not os.path.exists(dst):
                shutil.copyfile(src, dst)
            print(f'  {label:8} page as of {rel(wall):6.1f}s: {dst}')

    print(f'\nExtracted trace: {out}')


if __name__ == '__main__':
    main()
