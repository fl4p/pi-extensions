"""Read-only adapters for the four local transcript formats. Times are epoch seconds."""
from contextlib import closing
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3

ROOTS = {'pi': '.pi/agent/sessions', 'claude': '.claude/projects', 'codex': '.codex/sessions'}
TOOLS = {'bash', 'bash_background', 'grep', 'fetch_content', 'get_search_content',
         'exec_command', 'write_stdin', 'webfetch', 'shell', 'shell_command', 'fetch', 'web_fetch'}


def text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(b['text'] for b in value if isinstance(b, dict) and isinstance(b.get('text'), str))
    return ''


def unpack(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def jsonl(harness, path):
    calls = {}
    session = path.stem
    with path.open('rb') as lines:
        for line in lines:
            o = unpack(line.decode('utf8', 'replace'))
            kind = o.get('type')
            m = o.get('message') or {}
            blocks = m.get('content') if isinstance(m, dict) else None
            try:
                stamp = datetime.fromisoformat(o['timestamp'].replace('Z', '+00:00')).timestamp()
            except (KeyError, ValueError, TypeError, AttributeError):
                stamp = None
            if harness == 'pi':
                if kind == 'session':
                    session = o.get('id', session)
                if kind != 'message' or not isinstance(m, dict):
                    continue
                if m.get('role') == 'assistant' and isinstance(blocks, list):
                    for b in blocks:
                        if isinstance(b, dict) and b.get('type') == 'toolCall':
                            calls[b.get('id')] = unpack(b.get('arguments'))
                if m.get('role') == 'toolResult':
                    cid = m.get('toolCallId')
                    if isinstance(m.get('timestamp'), (float, int)):
                        stamp = m['timestamp'] / 1000
                    yield cid, m.get('toolName'), text(blocks), bool(m.get('isError')), calls.get(cid, {}), session, stamp
            elif harness == 'claude' and isinstance(blocks, list):
                session = o.get('sessionId') or session
                for b in blocks:
                    if not isinstance(b, dict):
                        continue
                    if b.get('type') == 'tool_use':
                        calls[b.get('id')] = b.get('name'), unpack(b.get('input'))
                    if b.get('type') == 'tool_result':
                        cid = b.get('tool_use_id')
                        tool, args = calls.get(cid, (None, {}))
                        yield cid, tool, text(b.get('content')), bool(b.get('is_error')), args, session, stamp
            elif harness == 'codex':
                a = o.get('payload') or {}
                if kind == 'session_meta':
                    session = a.get('id', session)
                if kind != 'response_item':
                    continue
                cid = a.get('call_id')
                if a.get('type') == 'function_call':
                    calls[cid] = a.get('name'), unpack(a.get('arguments'))
                if a.get('type') == 'function_call_output':
                    tool, args = calls.get(cid, (None, {}))
                    raw = a.get('output')
                    out = text(raw)
                    wrapped = unpack(raw)
                    code = (wrapped.get('metadata') or {}).get('exit_code') if isinstance(wrapped.get('metadata'), dict) else None
                    if code is not None:
                        out = text(wrapped.get('output'))
                    failed = str(code) != '0' if code is not None else bool(re.search(r'Process exited with code [1-9]', out[:300]))
                    yield cid, tool, out, failed, args, session, stamp


def opencode(start):
    for name in ('opencode.db', 'opencode-dev.db'):
        path = Path.home()/'.local/share/opencode'/name
        if not path.exists():
            continue
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
            query = """SELECT data, session_id, time_updated FROM part
                       WHERE time_updated >= ? AND json_extract(data, '$.type') = 'tool'
                       ORDER BY time_created, id"""
            for data, session, updated in db.execute(query, (int(start * 1000),)):
                part = json.loads(data)
                state = part['state']
                if state.get('status') in ('pending', 'running'):
                    continue
                stamp = ((state.get('time') or {}).get('end') or updated) / 1000
                failed = state.get('status') == 'error' or str((state.get('metadata') or {}).get('exit') or 0) != '0'
                out = text(state.get('output') or state.get('error'))
                yield part.get('callID'), part.get('tool'), out, failed, unpack(state.get('input')), session, stamp


def results(harness, start, end):
    if harness == 'opencode':
        rows = opencode(start)
    elif harness in ROOTS:
        root = Path.home()/ROOTS[harness]
        rows = (row for path in sorted(root.rglob('*.jsonl')) if path.stat().st_mtime >= start
                for row in jsonl(harness, path))
    else:
        raise ValueError(harness)
    return dedup(rows, harness, start, end)


def dedup(rows, harness, start, end):
    seen = set()
    for cid, tool, out, failed, args, session, stamp in rows:
        if not cid or not tool or stamp is None or not start <= stamp < end:
            continue
        if tool.lower() not in TOOLS and not (harness == 'pi' and tool == 'read'):
            continue
        out = out.encode('utf8', 'replace').decode()
        key = cid, hashlib.sha256(out.encode()).digest()
        if key not in seen:
            seen.add(key)
            yield dict(id=cid, tool=tool, text=out, failed=failed, args=args, session=session, timestamp=stamp)
