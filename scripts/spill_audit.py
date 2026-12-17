"""One-week local output-spill audit. Run with the vibe venv and Node 24+."""
import argparse
from collections import Counter
from datetime import datetime
import hashlib
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time

import tiktoken
from spill_sources import results

ROOT = Path(__file__).resolve().parent
STATE = Path.home() / "Library/Application Support/pi-output-audit-eb8c0e5"
SPILLS = Path(tempfile.gettempdir()) / "pi-output-spill"
NOTICE = re.compile(r'\[output-spill\] Omitted ~[^\n]+Full output saved to:\n  ([^\n]+/pi-output-spill/[\w.-]+\.txt)\nInspect with')
DIAG = re.compile(r'^(?:\S+:(?:\d+:){1,2} (?:fatal )?error:|.*?\(\d+,\d+\): error TS\d+:|(?:E +)?[\w.]+(?:Error|Exception): .+)')
REF = re.compile(r'/pi-output-spill/([\w.-]+\.txt)\b')
ENC = tiktoken.get_encoding("o200k_base")


def tokens(s):
    return len(ENC.encode_ordinary(s))


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


CODE_HASH = digest(''.join((ROOT / name).read_text() for name in
                           ('spill_audit.py', 'spill_sources.py', 'spill_replay.mjs')))


def clean(s):
    return re.sub(r'\x1b\[[0-9;]*m', '', s).strip()


def notice(row):
    # A shell command can print an old notice as part of its own output.
    prefix = re.sub(r'[^A-Za-z0-9._-]+', '_', row['id']).strip('_')[:80]
    return next((m for m in NOTICE.finditer(row['text'])
                 if prefix and Path(m[1]).name.startswith(prefix + '-')), None)


def original(path, row):
    # Transcript text is untrusted. Never open an arbitrary path from a notice.
    p = Path(path)
    if p.parent != SPILLS or SPILLS.is_symlink():
        return
    try:
        with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
                return
            raw = f.read()
    except OSError:
        return
    text = raw.decode()
    head = row['text'][:notice(row).start()].removesuffix('\n\n')
    if head and text.startswith(head):
        return text


def measure(proc, row, text, path, inspect):
    print(json.dumps([row['id'], text, row['failed'], path]), file=proc.stdin, flush=True)
    base, revised, head, tail, block = json.loads(proc.stdout.readline())
    lines = text.split('\n')
    start = head.count('\n') + 1
    end = len(lines) - tail.count('\n') - 1
    edge = set(map(clean, (head + '\n' + tail).split('\n')))
    diagnostics = [(i, clean(s)) for i, s in enumerate(lines[start:end], start+1)
                   if len(s) <= 500 and DIAG.match(clean(s)) and clean(s) not in edge]
    shown = {int(i): clean(s) for i, s in re.findall(r'^L(\d+): (.*)$', block, re.M)}
    hits = [shown.get(i) == s for i, s in diagnostics]
    if inspect and block:
        # Interactive local inspection only. Never include these lines in a report.
        print(digest(row['id'])[:10], repr(block[:550]))
    return dict(n=1, raw=tokens(text), base=tokens(base), revised=tokens(revised),
                excerpt=int(bool(block)), unflagged=int(bool(block) and not row['failed']),
                screened=int(row['failed'] and bool(hits)), recovered=int(row['failed'] and any(hits)),
                first=int(row['failed'] and bool(hits) and hits[0]),
                live_match=int(bool(path) and revised == row['text']))


@dataclass
class Spill:
    stamp: float
    session: str
    excerpt: bool
    revisited: bool = False


def analyze(rows, proc, capture=False, inspect=False):
    live, replay, parents = Counter(), Counter(), {}
    for row in rows:
        t = row['text']
        targets = []
        args = row['args']
        tool = row['tool'].lower()
        match = notice(row)
        if not capture and parents:
            arg = args.get('command') if tool.startswith('bash') else args.get('path')
            refs = set(REF.findall(str(arg))) if tool in ('bash','bash_background','grep','read') else set()
            targets = [parents[name] for name in refs if name in parents and parents[name].stamp <= row['timestamp']]
            if targets:
                live['followups'] += 1
                cost = tokens(t) + tokens(json.dumps(args, ensure_ascii=False, separators=(',', ':')))
                live['follow_tokens'] += cost
                if all(parent.excerpt for parent in targets):
                    live['excerpt_follow_tokens'] += cost
                elif any(parent.excerpt for parent in targets):
                    live['mixed_follow_tokens'] += cost
                live['reads' if tool == 'read' else 'searches' if tool == 'grep' or re.search(r'\b(rg|grep|ag)\b', str(arg)) else 'shell'] += 1
                for target in targets:
                    target.revisited = True
            elif (tool == 'grep' or (tool.startswith('bash') and re.search(r'\b(?:rg|grep|ag)\b', str(arg)))) and re.search(
                    r'error|fail|traceback|exception|panic|fatal', str(args.get('pattern') or arg), re.I):
                if any(0 <= row['timestamp'] - parent.stamp <= 600 and parent.session == row['session']
                       for parent in parents.values()):
                    live['possible_searches'] += 1
                    live['possible_result_tokens'] += tokens(t)
        if tool == 'read':
            continue
        if match:
            path = match[1]
            excerpt = '[output-spill] Error excerpts from omitted middle' in t[match.end():]
            parents[Path(path).name] = Spill(row['timestamp'], row['session'], excerpt)
            key = digest(json.dumps([row['id'], row['failed'], t]))
            live['spills'] += 1
            live['delivered'] += tokens(t)
            live['with_excerpt'] += int(excerpt)
            if inspect and excerpt:
                print(key[:10], repr(t.split('[output-spill] Error excerpts from omitted middle', 1)[1][:550]))
            record = STATE / (key + '.json')
            stored = json.loads(record.read_text()) if record.exists() else None
            metrics = stored['metrics'] if stored else None
            if stored and stored['script_sha256'] != CODE_HASH:
                live['different_script'] += 1
            if stored:
                live['previously_captured'] += 1
            if metrics is None:
                raw = original(path, row)
                if raw:
                    # Count real deliveries even when replay at 16 KiB would not spill.
                    metrics = (measure(proc, row, raw, path, inspect) if len(raw.encode()) > 16384
                               else dict(below_threshold=1, raw=tokens(raw)))
                    if capture:
                        tmp = record.with_suffix('.tmp')
                        tmp.write_text(json.dumps(dict(metrics=metrics, input_sha256=digest(raw),
                                                       script_sha256=CODE_HASH)))
                        tmp.replace(record)
            if metrics:
                if metrics.get('below_threshold'):
                    live['below_threshold'] += 1
                else:
                    replay.update(metrics)
                    live['excerpt_delta_replay'] += metrics['revised'] - metrics['base']
                if targets:
                    # A second spill made while fetching the first one is a recovery
                    # expense, not another independent opportunity to save tokens.
                    live['nested'] += 1
                    continue
                live['matched'] += 1
                live['original'] += metrics['raw']
                live['matched_delivery'] += tokens(t)
            else:
                live['missing'] += 1
        elif not capture and len(t.encode()) > 16384 and '[output-spill] Omitted ~' not in t:
            replay.update(measure(proc, row, t, None, inspect))
    live['revisited'] = sum(v.revisited for v in parents.values())
    live['revisited_with_excerpt'] = sum(v.revisited and v.excerpt for v in parents.values())
    if live['matched']:
        live['gross'] = live['original'] - live['matched_delivery']
        live['net_after_all_links'] = live['gross'] - live['follow_tokens']
    return dict(live), dict(replay)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('start', type=datetime.fromisoformat)
    parser.add_argument('end', type=datetime.fromisoformat)
    parser.add_argument('--capture', action='store_true')
    parser.add_argument('--inspect', action='store_true')
    parser.add_argument('--pi-only', action='store_true')
    opts = parser.parse_args()
    start, end = opts.start.timestamp(), opts.end.timestamp()
    if not (start < end and opts.start.tzinfo and opts.end.tzinfo):
        parser.error('Use increasing timezone-aware timestamps')
    os.umask(0o077)
    if opts.capture:
        if time.time() >= end:
            return
        start = max(start, time.time() - 86400)
        STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with subprocess.Popen(['node', str(ROOT/'spill_replay.mjs')], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as proc:
        try:
            for h in (['pi'] if opts.capture or opts.pi_only else ['pi','claude','codex','opencode']):
                rows = results(h, start, min(end, time.time()))
                if h == 'pi' and not opts.capture:
                    rows = sorted(rows, key=lambda row: row['timestamp'])
                live, replay = analyze(rows, proc, opts.capture, opts.inspect)
                print(json.dumps(dict(at=int(time.time()), harness=h, live=live if h=='pi' else None, replay=replay)))
        finally:
            proc.stdin.close()
        if proc.wait():
            raise SystemExit(proc.returncode)


if __name__ == '__main__':
    main()
